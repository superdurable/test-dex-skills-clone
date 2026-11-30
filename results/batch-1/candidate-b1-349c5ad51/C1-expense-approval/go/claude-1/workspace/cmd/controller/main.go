// Command controller starts the expense claim Worker and a minimal HTTP controller:
//
//	POST /claims                  start a claim
//	POST /claims/{number}/decision approve or reject as manager or finance director
//	GET  /claims/{number}         read the current state
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

type controller struct {
	client *dex.Client
	flow   *claims.ExpenseClaimFlow
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	address := env("DEX_ADDRESS", "localhost:8801")
	cache, err := blobcache.New(&blobcache.Config{Dir: env("CACHE_DIR", os.TempDir()+"/expense-claims-cache"), MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	flow := claims.NewExpenseClaimFlow(claims.FakePayroll{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return errors.Join(err, client.Close(), cache.Close())
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return errors.Join(err, worker.Stop(context.Background()), client.Close(), cache.Close())
	}

	c := &controller{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", c.startClaim)
	mux.HandleFunc("POST /claims/{number}/decision", c.submitDecision)
	mux.HandleFunc("GET /claims/{number}", c.getClaim)
	server := &http.Server{Addr: env("LISTEN_ADDRESS", ":8080"), Handler: mux}
	go func() {
		if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
			log.Print(err)
		}
	}()

	stop, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stopSignals()
	<-stop.Done()

	drain, drainCancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer drainCancel()
	shutdownErr := server.Shutdown(drain)
	stopErr := worker.Stop(drain)
	var runErr error
	select {
	case runErr = <-workerResult:
	case <-drain.Done():
		runErr = drain.Err()
	}
	return errors.Join(shutdownErr, stopErr, runErr, client.Close(), cache.Close())
}

func (c *controller) startClaim(w http.ResponseWriter, r *http.Request) {
	var claim claims.Claim
	if err := json.NewDecoder(r.Body).Decode(&claim); err != nil || claim.ClaimNumber == "" {
		http.Error(w, "claim number and claim fields are required", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	// The request ID is derived from the claim number, so a retried submission is the same start.
	requestID := "submit-" + claim.ClaimNumber
	_, err := c.client.StartFlow(ctx, c.flow, claim.ClaimNumber, claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		http.Error(w, "claim number already used by a different claim", http.StatusConflict)
		return
	}
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]string{"claimNumber": claim.ClaimNumber})
}

func (c *controller) submitDecision(w http.ResponseWriter, r *http.Request) {
	var decision claims.Decision
	if err := json.NewDecoder(r.Body).Decode(&decision); err != nil {
		http.Error(w, "invalid decision", http.StatusBadRequest)
		return
	}
	// A real deployment authenticates here and derives Role and Actor from the caller's identity.
	if decision.Role != claims.RoleManager && decision.Role != claims.RoleFinanceDirector {
		http.Error(w, "role must be manager or finance_director", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var result claims.DecisionResult
	var err error
	// A lock conflict means another decision is being recorded right now; retry for a verdict.
	for attempt := 0; attempt < 5; attempt++ {
		err = c.client.InvokeRPC(ctx, r.PathValue("number"), c.flow.SubmitDecision, decision, &result)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	var notActive *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &notActive) {
		// The claim closed while this decision was in flight. If the claim exists, another
		// decision already counted, so this one was not accepted.
		if _, describeErr := c.client.DescribeFlow(ctx, r.PathValue("number")); describeErr == nil {
			writeJSON(w, http.StatusConflict, claims.DecisionResult{Reason: "claim is already closed; another decision was accepted first"})
			return
		}
	}
	if c.writeFlowError(w, err) {
		return
	}
	status := http.StatusOK
	if !result.Accepted {
		status = http.StatusConflict // the decision was not accepted; the reason says why
	}
	writeJSON(w, status, result)
}

func (c *controller) getClaim(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	var state claims.ClaimState
	err := c.client.InvokeRPC(ctx, r.PathValue("number"), c.flow.GetClaimState, nil, &state)
	if c.writeFlowError(w, err) {
		return
	}
	writeJSON(w, http.StatusOK, state)
}

func (c *controller) writeFlowError(w http.ResponseWriter, err error) bool {
	if err == nil {
		return false
	}
	var notFound *dex.FlowNotFoundError
	var notActive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	switch {
	case errors.As(err, &notFound), errors.As(err, &notActive):
		http.Error(w, "claim not found, or already closed and no longer accepts decisions", http.StatusNotFound)
	case errors.As(err, &closing):
		http.Error(w, "claim is closing; read its state again", http.StatusConflict)
	default:
		http.Error(w, err.Error(), http.StatusBadGateway)
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
