// Command controller starts the Worker and Client of the parking sync process
// and exposes a minimal JSON HTTP API that starts an agreement, triggers every
// operator action, and reads the state. It has no UI.
//
// The external services are fixed-result functions:
//   - the meter service returns 100.00 per export (10000 cents per export slot);
//   - the ledger accepts every booking, except exports listed in
//     FAKE_LEDGER_REJECT (comma separated export numbers, for example "3"),
//     which it rejects with a fixed message until POST /fake-ledger/fix is called.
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
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"

	"parkingsync/parkingsync"
)

// ---- fixed-result fakes ----

type fakeMeter struct{}

func (fakeMeter) SumTakings(_ context.Context, _ string, since, upTo int) (int64, error) {
	return int64(upTo-since) * 10000, nil
}

type fakeLedger struct {
	mu       sync.Mutex
	rejected map[int]bool
	booked   map[string]parkingsync.LedgerEntry // by reference: repeats are one booking
}

func newFakeLedger(rejectList string) *fakeLedger {
	l := &fakeLedger{rejected: map[int]bool{}, booked: map[string]parkingsync.LedgerEntry{}}
	for _, part := range strings.Split(rejectList, ",") {
		if n, err := strconv.Atoi(strings.TrimSpace(part)); err == nil {
			l.rejected[n] = true
		}
	}
	return l
}

func (l *fakeLedger) Book(_ context.Context, entry parkingsync.LedgerEntry) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.rejected[entry.Export] {
		return errors.New("ledger rejected the booking: fiscal period is closed")
	}
	l.booked[entry.Reference] = entry
	return nil
}

func (l *fakeLedger) fix() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.rejected = map[int]bool{}
}

func (l *fakeLedger) bookings() []parkingsync.LedgerEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := []parkingsync.LedgerEntry{}
	for _, e := range l.booked {
		out = append(out, e)
	}
	return out
}

// ---- controller ----

type controller struct {
	client *dex.Client
	flow   *parkingsync.ParkingSyncFlow
	ledger *fakeLedger
}

func flowID(agreementID string) string { return "parking-sync-" + agreementID }

func main() {
	address := env("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
	listen := env("CONTROLLER_ADDRESS", "127.0.0.1:8090")

	cacheDir, err := os.MkdirTemp("", "parking-sync-cache-")
	must(err)
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	must(err)

	ledger := newFakeLedger(os.Getenv("FAKE_LEDGER_REJECT"))
	flow := parkingsync.NewParkingSyncFlow(fakeMeter{}, ledger)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	must(err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	must(err)
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	must(err)
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	must(worker.WaitPullRegistered(startup))
	cancel()

	c := &controller{client: client, flow: flow, ledger: ledger}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /agreements", c.start)                                            // {"agreementId","totalExports"}
	mux.HandleFunc("GET /agreements/{id}", c.state)                                        // read state
	mux.HandleFunc("POST /agreements/{id}/export-now", c.exportNow)                        // next export right now
	mux.HandleFunc("POST /agreements/{id}/skip-next", c.skipNext)                          // skip next export
	mux.HandleFunc("POST /agreements/{id}/exports/{n}/retry", c.retryFailed)               // retry one failed export
	mux.HandleFunc("POST /agreements/{id}/exports/{n}/skip", c.skipFailed)                 // skip one failed export
	mux.HandleFunc("POST /fake-ledger/fix", func(w http.ResponseWriter, _ *http.Request) { // "problem fixed"
		ledger.fix()
		reply(w, http.StatusOK, map[string]string{"ledger": "fixed"})
	})
	mux.HandleFunc("GET /fake-ledger/bookings", func(w http.ResponseWriter, _ *http.Request) {
		reply(w, http.StatusOK, ledger.bookings())
	})
	server := &http.Server{Addr: listen, Handler: mux}
	go func() {
		log.Printf("controller listening on http://%s (Dex Server %s)", listen, address)
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancelShutdown()
	_ = server.Shutdown(shutdown) // stop admitting requests first
	_ = worker.Stop(shutdown)     // then drain the Worker
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}

func (c *controller) start(w http.ResponseWriter, r *http.Request) {
	var input parkingsync.StartInput
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.AgreementID == "" || input.TotalExports <= 0 {
		reply(w, http.StatusBadRequest, map[string]string{"error": "need agreementId and a positive totalExports"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	requestID := "start-" + input.AgreementID // a retried start is the same start
	runID, err := c.client.StartFlow(ctx, c.flow, flowID(input.AgreementID), input, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	if err != nil {
		replyError(w, err)
		return
	}
	reply(w, http.StatusAccepted, map[string]string{"flowId": flowID(input.AgreementID), "runId": runID})
}

func (c *controller) state(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var state parkingsync.SyncState
	if err := c.client.InvokeRPC(ctx, flowID(r.PathValue("id")), c.flow.GetSyncState, nil, &state); err != nil {
		replyError(w, err)
		return
	}
	reply(w, http.StatusOK, state)
}

func (c *controller) exportNow(w http.ResponseWriter, r *http.Request) {
	c.request(w, r, c.flow.RequestExportNow)
}

func (c *controller) skipNext(w http.ResponseWriter, r *http.Request) {
	c.request(w, r, c.flow.RequestSkipNextExport)
}

func (c *controller) request(w http.ResponseWriter, r *http.Request, rpc func(dex.Context, dex.None) (*dex.RPCResult[dex.None], error)) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := c.client.InvokeRPC(ctx, flowID(r.PathValue("id")), rpc, nil, nil); err != nil {
		replyError(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]bool{"accepted": true})
}

func (c *controller) retryFailed(w http.ResponseWriter, r *http.Request) {
	c.decide(w, r, c.flow.RetryFailedExport)
}

func (c *controller) skipFailed(w http.ResponseWriter, r *http.Request) {
	c.decide(w, r, c.flow.SkipFailedExport)
}

func (c *controller) decide(w http.ResponseWriter, r *http.Request, rpc func(dex.Context, parkingsync.DecisionInput) (*dex.RPCResult[dex.None], error)) {
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil {
		reply(w, http.StatusBadRequest, map[string]string{"error": "export number must be an integer"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := c.client.InvokeRPC(ctx, flowID(r.PathValue("id")), rpc, parkingsync.DecisionInput{Export: int64(n)}, nil); err != nil {
		replyError(w, err)
		return
	}
	reply(w, http.StatusOK, map[string]bool{"accepted": true})
}

func replyError(w http.ResponseWriter, err error) {
	var notFound *dex.FlowNotActiveOrNotFoundError
	var flowNotFound *dex.FlowNotFoundError
	var lockConflict *dex.RPCLockConflictError
	var service *dex.ServiceError
	status := http.StatusBadGateway
	switch {
	case errors.As(err, &notFound), errors.As(err, &flowNotFound):
		status = http.StatusNotFound
	case errors.As(err, &lockConflict):
		status = http.StatusServiceUnavailable // retry the call
	case errors.As(err, &service) && service.Code == codes.FailedPrecondition:
		status = http.StatusConflict // the Flow rejected the request
	}
	reply(w, status, map[string]string{"error": err.Error()})
}

func reply(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func must(err error) {
	if err != nil {
		panic(fmt.Errorf("startup: %w", err))
	}
}
