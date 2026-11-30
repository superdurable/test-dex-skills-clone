package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"expenseclaims/claim"
	"fmt"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"time"
)

type fixedPayroll struct{}

func (fixedPayroll) Pay(ctx context.Context, c claim.Claim, reference string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(reference))
	return "PAY-" + hex.EncodeToString(sum[:8]), nil
}

type controller struct {
	client *dex.Client
	flow   *claim.Flow
}

func respond(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, code int, err error) {
	respond(w, code, map[string]string{"error": err.Error()})
}
func (c controller) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if r.Method == http.MethodPost && r.URL.Path == "/claims" {
		var in claim.Claim
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			fail(w, 400, err)
			return
		}
		if strings.TrimSpace(in.Number) == "" || strings.Contains(in.Number, "/") || strings.TrimSpace(in.Employee) == "" || strings.TrimSpace(in.Manager) == "" || strings.TrimSpace(in.Description) == "" || in.AmountCents <= 0 {
			fail(w, 400, errors.New("number, employee, manager, description and positive amount_cents required; number cannot contain slash"))
			return
		}
		b, _ := json.Marshal(in)
		sum := sha256.Sum256(b)
		requestID := hex.EncodeToString(sum[:])
		id := "expense-" + in.Number
		run, err := c.client.StartFlow(ctx, c.flow, id, in, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		if err != nil {
			fail(w, 409, err)
			return
		}
		respond(w, 202, map[string]string{"flow_id": id, "run_id": run})
		return
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 2 || parts[0] != "claims" {
		http.NotFound(w, r)
		return
	}
	id := "expense-" + parts[1]
	if len(parts) == 2 && r.Method == http.MethodGet {
		var state claim.State
		if err := c.client.InvokeRPC(ctx, id, c.flow.GetClaim, nil, &state); err != nil {
			fail(w, 500, err)
			return
		}
		respond(w, 200, state)
		return
	}
	if len(parts) == 3 && parts[2] == "decision" && r.Method == http.MethodPost {
		var d claim.Decision
		if err := json.NewDecoder(r.Body).Decode(&d); err != nil {
			fail(w, 400, err)
			return
		}
		var result claim.DecisionResult
		for {
			err := c.client.InvokeRPC(ctx, id, c.flow.DecideClaim, d, &result)
			if err == nil {
				if !result.Accepted {
					respond(w, 409, result)
				} else {
					respond(w, 200, result)
				}
				return
			}
			var conflict *dex.RPCLockConflictError
			if errors.As(err, &conflict) && ctx.Err() == nil {
				continue
			}
			var closed *dex.FlowNotActiveOrNotFoundError
			var closing *dex.FlowClosingError
			if errors.As(err, &closed) || errors.As(err, &closing) {
				respond(w, 409, claim.DecisionResult{Reason: "decision not accepted: claim is closed or closing"})
				return
			}
			fail(w, 500, err)
			return
		}
	}
	http.NotFound(w, r)
}
func main() {
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "localhost:9090"
	}
	director := os.Getenv("FINANCE_DIRECTOR")
	if director == "" {
		director = "finance-director"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".cache", MaxBytes: 1 << 28})
	if err != nil {
		log.Fatal(err)
	}
	defer cache.Close()
	flow := &claim.Flow{Payroll: fixedPayroll{}, Director: director}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		log.Fatal(err)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		log.Fatal(err)
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		log.Fatal(err)
	}
	workerErr := make(chan error, 1)
	go func() { workerErr <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err = worker.WaitPullRegistered(startup); err != nil {
		log.Fatal(err)
	}
	server := &http.Server{Addr: ":8080", Handler: controller{client, flow}, ReadHeaderTimeout: 5 * time.Second}
	go func() {
		if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Print(err)
		}
	}()
	fmt.Println("controller listening on http://localhost:8080")
	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	select {
	case <-signalCtx.Done():
	case err := <-workerErr:
		log.Printf("worker stopped: %v", err)
	}
	shutdown, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShutdown()
	_ = server.Shutdown(shutdown)
	_ = worker.Stop(shutdown)
}
