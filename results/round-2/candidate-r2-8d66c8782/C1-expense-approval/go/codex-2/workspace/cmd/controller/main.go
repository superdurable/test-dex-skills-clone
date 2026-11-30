package main

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"expenseclaims/claim"
	"fmt"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"os"
	"strings"
	"time"
)

// Fixed replacement for the payroll service. A real implementation must durably
// honor the reference across calls, including calls whose response was lost.
type fixedPayroll struct{}

func (fixedPayroll) Pay(_ context.Context, ref string, _ claim.Claim) (string, error) {
	return "PAY-" + fmt.Sprintf("%x", sha256.Sum256([]byte(ref)))[:16], nil
}

type command struct {
	Action   string         `json:"action"`
	Claim    claim.Claim    `json:"claim"`
	Number   string         `json:"number"`
	Decision claim.Decision `json:"decision"`
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &claim.ExpenseClaimFlow{Payroll: fixedPayroll{}}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return err
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	err = worker.WaitPullRegistered(ctx)
	cancel()
	if err != nil {
		return err
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		worker.Stop(ctx)
		<-done
	}()
	fmt.Fprintln(os.Stderr, "Ready: enter one JSON command per line (start, decide, get).")
	scan := bufio.NewScanner(os.Stdin)
	for scan.Scan() {
		var c command
		if err := json.Unmarshal(scan.Bytes(), &c); err != nil {
			printResult(nil, err)
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		var out any
		switch c.Action {
		case "start":
			b, _ := json.Marshal(c.Claim)
			sum := sha256.Sum256(b)
			request := hex.EncodeToString(sum[:])
			id := "claim-" + c.Claim.Number
			if c.Claim.Number == "" {
				err = errors.New("claim number required")
				break
			}
			_, err = client.StartFlow(ctx, flow, id, c.Claim, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
			out = map[string]string{"flowId": id}
		case "decide":
			var result claim.DecisionResult
			for {
				err = client.InvokeRPC(ctx, "claim-"+c.Number, flow.SubmitDecision, c.Decision, &result)
				var conflict *dex.RPCLockConflictError
				if !errors.As(err, &conflict) {
					break
				}
				select {
				case <-ctx.Done():
					err = ctx.Err()
				case <-time.After(20 * time.Millisecond):
					continue
				}
				break
			}
			var closed *dex.FlowNotActiveOrNotFoundError
			if errors.As(err, &closed) {
				err = nil
				result = claim.DecisionResult{Reason: "decision not accepted: claim is closed or not found"}
			}
			out = result
		case "get":
			var state claim.State
			err = client.InvokeRPC(ctx, "claim-"+c.Number, flow.GetClaim, nil, &state)
			out = state
		default:
			err = fmt.Errorf("unknown action %q", strings.TrimSpace(c.Action))
		}
		cancel()
		printResult(out, err)
	}
	return scan.Err()
}
func printResult(v any, err error) {
	result := map[string]any{"result": v}
	if err != nil {
		result["error"] = err.Error()
	}
	b, _ := json.Marshal(result)
	fmt.Println(string(b))
}
