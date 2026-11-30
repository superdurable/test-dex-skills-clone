// Command controller runs the Dex Worker for expense claims and a minimal HTTP
// controller: start a claim, submit decisions, read state.
//
//	POST /claims                      {claimNumber, employee, manager, amountUsd, description}
//	POST /claims/{number}/decisions   {role, actor, approve, comment}
//	GET  /claims/{number}
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenses/claims"
)

type server struct {
	client *dex.Client
	flow   *claims.ExpenseClaimFlow
}

func main() {
	dexAddr := flag.String("dex-address", "127.0.0.1:8801", "Dex server gRPC address")
	listen := flag.String("listen", "127.0.0.1:8090", "HTTP listen address")
	cacheDir := flag.String("cache-dir", ".local/cache", "blob cache directory")
	flag.Parse()

	payrollURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if payrollURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: *cacheDir, MaxBytes: 1 << 30})
	must(err)
	flow := claims.NewExpenseClaimFlow(&claims.PayrollClient{BaseURL: payrollURL, HTTP: &http.Client{Timeout: 20 * time.Second}})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	must(err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *dexAddr})
	must(err)
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: *dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	must(err)
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	must(worker.WaitPullRegistered(sctx))
	cancel()

	s := &server{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", s.start)
	mux.HandleFunc("POST /claims/{number}/decisions", s.decide)
	mux.HandleFunc("GET /claims/{number}", s.get)
	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", *listen)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	_ = worker.Stop(ctx)
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func write(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *server) start(w http.ResponseWriter, r *http.Request) {
	var c claims.Claim
	if err := json.NewDecoder(r.Body).Decode(&c); err != nil {
		write(w, 400, map[string]string{"error": "invalid JSON"})
		return
	}
	if c.ClaimNumber == "" || c.Employee == "" || c.Manager == "" || c.AmountUSD <= 0 || strings.Contains(c.ClaimNumber, "/") {
		write(w, 400, map[string]string{"error": "claimNumber, employee, manager and a positive amountUsd are required"})
		return
	}
	// The claim number is the Flow ID and the request ID: a repeated submit of
	// the same claim returns the existing run, never a second claim.
	reqID := "submit-" + c.ClaimNumber
	_, err := s.client.StartFlow(r.Context(), s.flow, c.ClaimNumber, c, dex.StartFlowOptions{
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		write(w, 409, map[string]string{"error": "claim number already exists"})
		return
	}
	if err != nil {
		write(w, 502, map[string]string{"error": err.Error()})
		return
	}
	write(w, 202, map[string]string{"claimNumber": c.ClaimNumber})
}

func (s *server) decide(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var d claims.Decision
	if err := json.NewDecoder(r.Body).Decode(&d); err != nil {
		write(w, 400, map[string]string{"error": "invalid JSON"})
		return
	}
	var out claims.DecisionResult
	var err error
	// A lock conflict means another decision is being admitted right now; it
	// refuses at once, so retry briefly. The loser then sees the winner's state.
	for attempt := 0; attempt < 8; attempt++ {
		out = claims.DecisionResult{}
		err = s.client.InvokeRPC(r.Context(), number, s.flow.SubmitDecision, d, &out)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			break
		}
		time.Sleep(time.Duration(50*(attempt+1)) * time.Millisecond)
	}
	var nf *dex.FlowNotFoundError
	var na *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	var conflict *dex.RPCLockConflictError
	switch {
	case err == nil && out.Accepted:
		write(w, 200, out)
	case err == nil:
		write(w, 409, out) // decision not accepted
	case errors.As(err, &nf):
		write(w, 404, map[string]string{"error": "claim not found"})
	case errors.As(err, &na), errors.As(err, &closing):
		write(w, 409, claims.DecisionResult{Accepted: false, Reason: "claim no longer accepts decisions"})
	case errors.As(err, &conflict):
		write(w, 503, map[string]string{"error": "busy, retry"})
	default:
		write(w, 502, map[string]string{"error": err.Error()})
	}
}

func (s *server) get(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var v claims.View
	err := s.client.InvokeRPC(r.Context(), number, s.flow.GetClaim, nil, &v)
	var nf *dex.FlowNotFoundError
	var na *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &nf) || errors.As(err, &na) {
		write(w, 404, map[string]string{"error": "claim not found"})
		return
	}
	if err != nil {
		write(w, 502, map[string]string{"error": err.Error()})
		return
	}
	write(w, 200, v)
}
