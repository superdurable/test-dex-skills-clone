// Command controller runs the expense claim Worker and a minimal JSON HTTP controller.
//
//	POST /claims                 start a claim
//	POST /claims/{number}/decision   manager / finance director approves or rejects
//	GET  /claims/{number}        current state
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

type controller struct {
	client *dex.Client
	flow   *claims.ExpenseClaimFlow
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	payrollURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if payrollURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	dexAddr := env("DEX_ADDRESS", "localhost:8801")
	listen := env("CONTROLLER_ADDR", "127.0.0.1:8080")
	escalation := claims.DefaultEscalationAfter
	if s := os.Getenv("ESCALATION_SECONDS"); s != "" { // test aid only
		n, err := strconv.Atoi(s)
		if err != nil || n <= 0 {
			log.Fatal("bad ESCALATION_SECONDS")
		}
		escalation = time.Duration(n) * time.Second
	}

	cacheDir, err := os.MkdirTemp("", "expense-claims-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		log.Fatal(err)
	}
	flow := claims.NewExpenseClaimFlow(&claims.PayrollClient{BaseURL: payrollURL, HTTP: &http.Client{Timeout: 20 * time.Second}}, escalation)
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
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		log.Fatal(err)
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	if err := worker.WaitPullRegistered(startCtx); err != nil {
		log.Fatal(err)
	}
	cancel()

	c := &controller{client: client, flow: flow}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", c.submit)
	mux.HandleFunc("POST /claims/{number}/decision", c.decide)
	mux.HandleFunc("GET /claims/{number}", c.get)
	srv := &http.Server{Addr: listen, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", listen)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	_ = worker.Stop(ctx)
	<-workerResult
	_ = client.Close()
	_ = cache.Close()
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

func (c *controller) submit(w http.ResponseWriter, r *http.Request) {
	var in claims.ClaimInput
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		writeErr(w, 400, "invalid JSON: "+err.Error())
		return
	}
	in.ClaimNumber = strings.TrimSpace(in.ClaimNumber)
	switch {
	case in.ClaimNumber == "" || strings.ContainsAny(in.ClaimNumber, "/ "):
		writeErr(w, 400, "claim_number is required and must not contain spaces or '/'")
		return
	case in.Employee == "" || in.Manager == "":
		writeErr(w, 400, "employee and manager are required")
		return
	case !(in.AmountUSD > 0) || in.AmountUSD > 1e9:
		writeErr(w, 400, "amount_usd must be a positive number")
		return
	}
	initial, err := dex.InitialAttribute(claims.ClaimState, claims.ClaimView{Claim: in, Status: claims.StatusSubmitted})
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// A retry of the identical submission is accepted; a different claim under the same number is refused.
	b, _ := json.Marshal(in)
	reqID := "submit-" + in.ClaimNumber + "-" + hex.EncodeToString(b)
	if len(reqID) > 400 {
		reqID = reqID[:400]
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	_, err = c.client.StartFlow(ctx, c.flow, in.ClaimNumber, in, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{initial},
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var dup *dex.FlowAlreadyStartedError
	if errors.As(err, &dup) {
		writeErr(w, 409, "a claim with this number already exists")
		return
	}
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	c.writeState(w, r, in.ClaimNumber, 202)
}

type decisionRequest struct {
	Source    string `json:"source"`
	Decider   string `json:"decider"`
	Approved  bool   `json:"approved"`
	Comment   string `json:"comment"`
	RequestID string `json:"request_id"` // optional; lets a caller retry safely
}

func (c *controller) decide(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var in decisionRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in); err != nil {
		writeErr(w, 400, "invalid JSON: "+err.Error())
		return
	}
	reqID := in.RequestID
	if reqID == "" {
		buf := make([]byte, 16)
		_, _ = rand.Read(buf)
		reqID = hex.EncodeToString(buf)
	}
	reqID = "decision-" + number + "-" + reqID
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	var out claims.DecisionOutput
	var err error
	// An RPC that meets a held lock fails at once; retry with the same request ID.
	for attempt := 0; attempt < 20; attempt++ {
		err = c.client.InvokeRPCWithOptions(ctx, number, c.flow.SubmitDecision,
			claims.DecisionInput{Source: in.Source, Decider: in.Decider, Approved: in.Approved, Comment: in.Comment},
			&out, dex.RPCInvokeOptions{RequestID: &reqID})
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Duration(50*(attempt+1)) * time.Millisecond):
		}
	}
	var notFound *dex.FlowNotActiveOrNotFoundError
	var conflict *dex.RPCLockConflictError
	switch {
	case errors.As(err, &notFound):
		// The claim is unknown or already finished; nothing more can be decided.
		writeErr(w, 409, "decision not accepted: claim not found or no longer open for decisions")
	case errors.As(err, &conflict):
		writeErr(w, 503, "claim is busy, try again")
	case err != nil:
		writeErr(w, 502, err.Error())
	case !out.Accepted:
		writeJSON(w, 409, out)
	default:
		writeJSON(w, 200, out)
	}
}

func (c *controller) get(w http.ResponseWriter, r *http.Request) {
	c.writeState(w, r, r.PathValue("number"), 200)
}

func (c *controller) writeState(w http.ResponseWriter, r *http.Request, number string, okCode int) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var view claims.ClaimView
	res, err := c.client.GetAttributes(ctx, number, dex.ReadAttribute(claims.ClaimState, &view))
	var notFound *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &notFound) {
		writeErr(w, 404, "claim not found")
		return
	}
	if err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	_ = res
	writeJSON(w, okCode, view)
}
