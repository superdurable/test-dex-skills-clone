// Command controller runs the Dex Worker for the budget revision round and a minimal HTTP controller
// that starts rounds and reads their state. It has no UI.
//
//	POST /rounds              {"round_id":"2026-Q4","adjustments":[{"department":"Marketing","amount_usd":1200}]}
//	GET  /rounds/{id}         live status: round state and each department's progress/outcome
//	GET  /rounds/{id}/report  the final report (409 until the round has ended)
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"budgetround/round"
)

type app struct {
	flow   *round.BudgetRoundFlow
	client *dex.Client
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	servicesURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if servicesURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	dexAddr := env("DEX_ADDRESS", "localhost:8801")
	cache, err := blobcache.New(&blobcache.Config{Dir: env("CACHE_DIR", "./.blobcache"), MaxBytes: 1 << 30})
	if err != nil {
		log.Fatal(err)
	}
	flow := round.NewBudgetRoundFlow(round.NewServices(servicesURL))
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		log.Fatal(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddr})
	if err != nil {
		log.Fatal(err)
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		log.Fatal(err)
	}
	workerDone := make(chan error, 1)
	go func() { workerDone <- worker.Start() }()
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	if err := worker.WaitPullRegistered(sctx); err != nil {
		log.Fatalf("worker did not register: %v", err)
	}
	cancel()

	a := &app{flow: flow, client: client}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /rounds", a.start)
	mux.HandleFunc("GET /rounds/{id}", a.status)
	mux.HandleFunc("GET /rounds/{id}/report", a.report)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) })
	srv := &http.Server{Addr: env("LISTEN", "127.0.0.1:8080"), Handler: mux}
	go func() {
		log.Printf("controller listening on %s (dex %s)", srv.Addr, dexAddr)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	select {
	case <-sig:
	case err := <-workerDone:
		log.Printf("worker stopped: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	_ = worker.Stop(ctx)
	_ = client.Close()
	_ = cache.Close()
}

func flowID(id string) string { return "budget-round-" + id }

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

type startRequest struct {
	RoundID     string             `json:"round_id"`
	Adjustments []round.Adjustment `json:"adjustments"`
}

func (a *app) start(w http.ResponseWriter, r *http.Request) {
	var req startRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		fail(w, 400, "invalid JSON: "+err.Error())
		return
	}
	if req.RoundID == "" || strings.ContainsAny(req.RoundID, "/ ") {
		fail(w, 400, "round_id is required and must not contain '/' or spaces")
		return
	}
	seen := map[string]bool{}
	for _, adj := range req.Adjustments {
		if strings.TrimSpace(adj.Department) == "" {
			fail(w, 400, "every adjustment needs a department")
			return
		}
		if seen[adj.Department] {
			fail(w, 400, "duplicate department: "+adj.Department)
			return
		}
		seen[adj.Department] = true
	}
	// RequestID = round id: a repeated POST of the same round is recognized as the same start.
	rid := req.RoundID
	_, err := a.client.StartFlow(r.Context(), a.flow, flowID(req.RoundID),
		round.RoundInput{Adjustments: req.Adjustments},
		dex.StartFlowOptions{RequestID: &rid, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}})
	if err != nil {
		var already *dex.FlowAlreadyStartedError
		if errors.As(err, &already) {
			fail(w, 409, "round "+req.RoundID+" already exists")
			return
		}
		fail(w, 502, err.Error())
		return
	}
	writeJSON(w, 202, map[string]string{"round_id": req.RoundID, "flow_id": flowID(req.RoundID)})
}

func (a *app) readStatus(r *http.Request) (*round.Status, int, error) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var st round.Status
	if err := a.client.InvokeRPC(ctx, flowID(r.PathValue("id")), a.flow.GetRoundStatus, nil, &st); err != nil {
		var nf *dex.FlowNotActiveOrNotFoundError
		if errors.As(err, &nf) {
			return nil, 404, errors.New("round not found")
		}
		return nil, 502, err
	}
	return &st, 200, nil
}

func (a *app) status(w http.ResponseWriter, r *http.Request) {
	st, code, err := a.readStatus(r)
	if err != nil {
		fail(w, code, err.Error())
		return
	}
	st.Report = nil
	writeJSON(w, 200, st)
}

func (a *app) report(w http.ResponseWriter, r *http.Request) {
	st, code, err := a.readStatus(r)
	if err != nil {
		fail(w, code, err.Error())
		return
	}
	if st.Report == nil {
		fail(w, 409, "round has not ended yet (state: "+st.State+")")
		return
	}
	writeJSON(w, 200, st.Report)
}
