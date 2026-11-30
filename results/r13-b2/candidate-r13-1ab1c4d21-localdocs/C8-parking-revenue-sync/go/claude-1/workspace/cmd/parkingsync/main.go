// Command parkingsync runs the Dex Worker and a minimal HTTP controller.
//
//	POST /agreements                       {"id":"city-meters","total":360}
//	GET  /agreements/{id}                  status (done count, failed exports awaiting a decision)
//	POST /agreements/{id}/export-now
//	POST /agreements/{id}/skip-next
//	POST /agreements/{id}/exports/{n}/retry
//	POST /agreements/{id}/exports/{n}/skip
package main

import (
	"context"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	psync "parkingsync/sync"
)

func main() {
	dexAddr := flag.String("dex", "127.0.0.1:8801", "Dex Server gRPC address")
	listen := flag.String("listen", "127.0.0.1:8090", "controller listen address")
	cacheDir := flag.String("cache-dir", ".local/worker-cache", "blob cache dir")
	flag.Parse()
	base := os.Getenv("DEX_TEST_SERVICES_URL")
	if base == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	flow := psync.NewFlow(psync.NewServices(base))

	cache, err := blobcache.New(&blobcache.Config{Dir: *cacheDir, MaxBytes: 1 << 30})
	check(err)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	check(err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *dexAddr})
	check(err)
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: *dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	check(err)
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	check(worker.WaitPullRegistered(sctx))
	cancel()

	rpc := func(w http.ResponseWriter, r *http.Request, id string, method any, in any) {
		var out dex.None
		var err error
		ctx, c := context.WithTimeout(r.Context(), 30*time.Second)
		defer c()
		err = client.InvokeRPC(ctx, id, method, in, &out)
		if err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
			return
		}
		writeJSON(w, map[string]string{"ok": "true"})
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/agreements", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ID    string `json:"id"`
			Total int    `json:"total"`
		}
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&in) != nil || in.ID == "" || in.Total <= 0 {
			http.Error(w, `POST {"id":"...","total":N}`, http.StatusBadRequest)
			return
		}
		ctx, c := context.WithTimeout(r.Context(), 30*time.Second)
		defer c()
		reqID := "start-" + in.ID
		runID, err := client.StartFlow(ctx, flow, in.ID, psync.StartInput{Total: in.Total}, dex.StartFlowOptions{
			RequestID:      &reqID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, map[string]string{"flowId": in.ID, "runId": runID})
	})
	mux.HandleFunc("/agreements/", func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(strings.TrimPrefix(r.URL.Path, "/agreements/"), "/"), "/")
		id := parts[0]
		switch {
		case len(parts) == 1 && r.Method == http.MethodGet:
			ctx, c := context.WithTimeout(r.Context(), 30*time.Second)
			defer c()
			var st psync.Progress
			if err := client.InvokeRPC(ctx, id, flow.GetAgreementStatus, nil, &st); err != nil {
				http.Error(w, err.Error(), http.StatusNotFound)
				return
			}
			info, _ := client.DescribeFlow(ctx, id)
			writeJSON(w, map[string]any{"progress": st, "flow": info})
		case len(parts) == 2 && r.Method == http.MethodPost && parts[1] == "export-now":
			rpc(w, r, id, flow.ExportNow, nil)
		case len(parts) == 2 && r.Method == http.MethodPost && parts[1] == "skip-next":
			rpc(w, r, id, flow.SkipNextExport, nil)
		case len(parts) == 4 && r.Method == http.MethodPost && parts[1] == "exports" && (parts[3] == "retry" || parts[3] == "skip"):
			n, err := strconv.Atoi(parts[2])
			if err != nil {
				http.Error(w, "bad export number", http.StatusBadRequest)
				return
			}
			rpc(w, r, id, flow.DecideFailedExport, psync.DecisionInput{ExportNumber: n, Decision: parts[3]})
		default:
			http.NotFound(w, r)
		}
	})
	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() { log.Println("controller on", *listen); log.Println(srv.ListenAndServe()) }()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	<-sig
	shut, c := context.WithTimeout(context.Background(), 30*time.Second)
	defer c()
	_ = srv.Shutdown(shut)
	_ = worker.Stop(shut)
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
