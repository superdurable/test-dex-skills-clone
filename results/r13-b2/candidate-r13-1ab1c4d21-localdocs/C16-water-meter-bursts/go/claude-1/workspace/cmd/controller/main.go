// Controller: starts the Dex worker and client, accepts readings over HTTP
// (POST /readings) and reads a meter's progress (GET /meters/{id}).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"meterreadings/meterflow"
)

type controller struct {
	client *dex.Client
	flow   *meterflow.MeterFlow
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	addr := env("DEX_ADDRESS", "localhost:8801")
	listen := env("CONTROLLER_ADDR", "127.0.0.1:8090")
	cacheDir := env("CACHE_DIR", ".worker-cache")

	services, err := meterflow.NewServices()
	if err != nil {
		log.Fatal(err)
	}
	flow := meterflow.NewMeterFlow(services)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		log.Fatal(err)
	}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		log.Fatal(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		log.Fatal(err)
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		log.Fatal(err)
	}
	workerDone := make(chan error, 1)
	go func() { workerDone <- worker.Start() }()
	startCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	if err := worker.WaitPullRegistered(startCtx); err != nil {
		log.Fatal(err)
	}
	cancel()

	c := &controller{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /readings", c.postReading)
	mux.HandleFunc("GET /meters/{id}", c.getMeter)
	srv := &http.Server{Addr: listen, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", listen)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	shutCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
	_ = worker.Stop(shutCtx)
	<-workerDone
	_ = client.Close()
	_ = cache.Close()
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (c *controller) postReading(w http.ResponseWriter, r *http.Request) {
	var rd meterflow.Reading
	if err := json.NewDecoder(r.Body).Decode(&rd); err != nil || rd.MeterID == "" {
		writeJSON(w, 400, map[string]string{"error": "need meter_id, sequence, volume_liters"})
		return
	}
	if err := c.accept(r.Context(), rd); err != nil {
		writeJSON(w, 503, map[string]string{"error": err.Error(), "retry": "send the same reading again"})
		return
	}
	writeJSON(w, 202, map[string]any{"accepted": true, "meter_id": rd.MeterID, "sequence": rd.Sequence})
}

// accept starts the meter's run, or publishes to its active run. Request IDs are
// derived from meter and sequence so a resent reading is recognised.
func (c *controller) accept(ctx context.Context, rd meterflow.Reading) error {
	flowID := meterflow.FlowID(rd.MeterID)
	key := fmt.Sprintf("%s:%d", rd.MeterID, rd.Sequence)
	startID := "start:" + key
	publishID := "publish:" + key
	for attempt := 0; attempt < 12; attempt++ {
		_, err := c.client.StartFlow(ctx, c.flow, flowID, meterflow.StepInput{Reading: &rd}, dex.StartFlowOptions{
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
			RequestID:      &startID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		if err == nil {
			return nil
		}
		var started *dex.FlowAlreadyStartedError
		if !errors.As(err, &started) {
			return err
		}
		err = c.client.InvokeRPCWithOptions(ctx, flowID, c.flow.SubmitReading, rd, nil,
			dex.RPCInvokeOptions{RequestID: &publishID})
		if err == nil {
			return nil
		}
		var inactive *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if !errors.As(err, &inactive) && !errors.As(err, &closing) {
			return err
		}
		// The run closed (or is closing) under us: start again after a short pause.
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(50*(attempt+1)) * time.Millisecond):
		}
	}
	return errors.New("reading not confirmed")
}

func (c *controller) getMeter(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var p meterflow.Progress
	err := c.client.InvokeRPC(r.Context(), meterflow.FlowID(id), c.flow.GetProgress, dex.None(nil), &p)
	var nf *dex.FlowNotFoundError
	var inactive *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &nf) || errors.As(err, &inactive) {
		writeJSON(w, 200, map[string]any{"meter_id": id, "running": false, "progress": p})
		return
	}
	if err != nil {
		writeJSON(w, 500, map[string]string{"error": err.Error()})
		return
	}
	info, _ := c.client.DescribeFlow(r.Context(), meterflow.FlowID(id))
	writeJSON(w, 200, map[string]any{"meter_id": id, "status": fmt.Sprint(info.Status), "progress": p})
}
