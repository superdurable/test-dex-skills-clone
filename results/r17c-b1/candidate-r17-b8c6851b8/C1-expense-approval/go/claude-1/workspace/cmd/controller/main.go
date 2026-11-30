// Controller: starts the claims Worker and exposes a minimal HTTP API.
//
//	POST /claims                     submit a claim
//	POST /claims/{number}/decisions  manager / finance director decision
//	GET  /claims/{number}            current state
//
// Env: DEX_ADDRESS (Dex Server gRPC host:port, required), DEX_TEST_SERVICES_URL (required),
// CONTROLLER_ADDR (default 127.0.0.1:8080), CACHE_DIR (default a temp dir).
package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"math"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

type server struct {
	client *dex.Client
	flow   *claims.ExpenseClaimFlow
}

// ClaimView is what employees, managers and the finance director see.
type ClaimView struct {
	ClaimNumber   string           `json:"claim_number"`
	Employee      string           `json:"employee"`
	Manager       string           `json:"manager"`
	AmountUSD     float64          `json:"amount_usd"`
	Description   string           `json:"description"`
	Status        string           `json:"status"`
	AwaitingRole  string           `json:"awaiting_decision_from,omitempty"`
	Decision      *claims.Decision `json:"decision,omitempty"`
	PaymentNumber string           `json:"payment_number,omitempty"`
}

func main() {
	addr := mustEnv("DEX_ADDRESS")
	payroll := &claims.PayrollClient{BaseURL: strings.TrimRight(mustEnv("DEX_TEST_SERVICES_URL"), "/"), HTTP: &http.Client{Timeout: 20 * time.Second}}
	cacheDir := os.Getenv("CACHE_DIR")
	if cacheDir == "" {
		d, err := os.MkdirTemp("", "claims-cache")
		must(err)
		cacheDir = d
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	must(err)
	flow := claims.NewExpenseClaimFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	must(err)
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	must(err)
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	must(err)
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	must(worker.WaitPullRegistered(startCtx))
	cancel()

	s := &server{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", s.submit)
	mux.HandleFunc("POST /claims/{number}/decisions", s.decide)
	mux.HandleFunc("GET /claims/{number}", s.get)
	listen := os.Getenv("CONTROLLER_ADDR")
	if listen == "" {
		listen = "127.0.0.1:8080"
	}
	srv := &http.Server{Addr: listen, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", listen)

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	_ = worker.Stop(ctx)
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}

func (s *server) submit(w http.ResponseWriter, r *http.Request) {
	var in claims.ClaimInput
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	if in.ClaimNumber == "" || in.Employee == "" || in.Manager == "" || in.Description == "" ||
		in.AmountUSD <= 0 || math.IsNaN(in.AmountUSD) || math.IsInf(in.AmountUSD, 0) || strings.ContainsAny(in.ClaimNumber, "/ ") {
		writeJSON(w, 400, map[string]string{"error": "claim_number (no spaces or /), employee, manager, description and a positive amount_usd are required"})
		return
	}
	// The same claim submitted twice with identical content is one start; different content is a conflict.
	enc, _ := json.Marshal(in)
	sum := sha256.Sum256(enc)
	requestID := "submit-" + in.ClaimNumber + "-" + hex.EncodeToString(sum[:8])
	_, err := s.client.StartFlow(r.Context(), s.flow, claims.FlowID(in.ClaimNumber), in, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var started *dex.FlowAlreadyStartedError
	if errors.As(err, &started) {
		writeJSON(w, 409, map[string]string{"error": "claim number already exists with different content"})
		return
	}
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, 202, map[string]string{"claim_number": in.ClaimNumber, "flow_id": claims.FlowID(in.ClaimNumber)})
}

func (s *server) decide(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var req claims.DecisionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, 400, map[string]string{"error": "invalid JSON: " + err.Error()})
		return
	}
	var out claims.DecisionResult
	var err error
	var conflict *dex.RPCLockConflictError
	// A concurrent decision holds the claim briefly; retry so the loser gets a definite "not accepted".
	for attempt := 0; attempt < 10; attempt++ {
		out = claims.DecisionResult{}
		err = s.client.InvokeRPC(r.Context(), claims.FlowID(number), s.flow.DecideClaim, req, &out)
		if !errors.As(err, &conflict) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		var nf *dex.FlowNotActiveOrNotFoundError
		switch {
		case errors.As(err, &nf):
			writeJSON(w, 404, map[string]string{"error": "claim not found"})
		case errors.As(err, &conflict):
			writeJSON(w, 503, map[string]string{"error": "claim is busy, try again"})
		default:
			writeJSON(w, 502, map[string]string{"error": err.Error()})
		}
		return
	}
	if !out.Accepted {
		writeJSON(w, 409, out) // decision not accepted
		return
	}
	writeJSON(w, 200, out)
}

func (s *server) get(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var state claims.ClaimState
	res, err := s.client.GetAttributes(r.Context(), claims.FlowID(number), dex.ReadAttribute(claims.ClaimStateAttr, &state))
	var nf *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &nf) {
		writeJSON(w, 404, map[string]string{"error": "claim not found"})
		return
	}
	if err != nil {
		writeJSON(w, 502, map[string]string{"error": err.Error()})
		return
	}
	_ = res
	if state.Claim.ClaimNumber == "" { // started but first Step not yet committed
		writeJSON(w, 200, map[string]string{"claim_number": number, "status": "submitting"})
		return
	}
	c := state.Claim
	writeJSON(w, 200, ClaimView{c.ClaimNumber, c.Employee, c.Manager, c.AmountUSD, c.Description,
		state.Status, state.AwaitingRole(), state.Decision, state.PaymentNumber})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func mustEnv(k string) string {
	v := os.Getenv(k)
	if v == "" {
		log.Fatalf("%s is required", k)
	}
	return v
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
