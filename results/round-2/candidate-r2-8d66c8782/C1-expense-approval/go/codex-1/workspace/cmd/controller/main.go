package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"expenseclaims/claims"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	addr := flag.String("server", "localhost:8080", "Dex FlowService address")
	cacheDir := flag.String("cache", ".dex-cache", "blob cache directory")
	flag.Parse()
	args := flag.Args()
	if len(args) < 1 {
		return errors.New("usage: controller [options] worker|start|decide|state [JSON or claim number]")
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: *cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &claims.ExpenseClaimFlow{Payroll: claims.FixedPayroll{}}
	reg, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(reg, cache, dex.ClientOptions{FlowServiceAddress: *addr})
	if err != nil {
		return err
	}
	defer client.Close()
	if args[0] == "worker" {
		w, e := dex.NewWorker(reg, cache, dex.WorkerOptions{FlowServiceAddress: *addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
		if e != nil {
			return e
		}
		return w.Start()
	}
	if len(args) != 2 {
		return errors.New("expected one JSON argument or claim number")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch args[0] {
	case "start":
		var c claims.Claim
		if err = json.Unmarshal([]byte(args[1]), &c); err != nil {
			return err
		}
		if c.Number == "" || c.Employee == "" || c.Manager == "" || c.Director == "" || c.AmountCents <= 0 || c.Description == "" {
			return errors.New("all claim fields are required and amountCents must be positive")
		}
		b, _ := json.Marshal(c)
		h := sha256.Sum256(b)
		request := hex.EncodeToString(h[:])
		id := "claim-" + c.Number
		_, err = client.StartFlow(ctx, flow, id, c, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(map[string]string{"flowId": id})
	case "decide":
		var input struct {
			Number string `json:"number"`
			claims.Decision
		}
		if err = json.Unmarshal([]byte(args[1]), &input); err != nil {
			return err
		}
		var result claims.DecisionResult
		for {
			err = client.InvokeRPC(ctx, "claim-"+input.Number, flow.SubmitDecision, input.Decision, &result)
			var conflict *dex.RPCLockConflictError
			if !errors.As(err, &conflict) {
				break
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(50 * time.Millisecond):
			}
		}
		var closed *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if errors.As(err, &closed) || errors.As(err, &closing) {
			result.Reason = "decision not accepted: claim is no longer open"
			err = nil
		}
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(result)
	case "state":
		var s claims.State
		read, err := client.GetAttributes(ctx, "claim-"+args[1], dex.ReadAttribute(claims.ClaimState, &s))
		if err != nil {
			return err
		}
		if !read.IsSet(claims.ClaimState) {
			return json.NewEncoder(os.Stdout).Encode(map[string]string{"status": "initializing"})
		}
		return json.NewEncoder(os.Stdout).Encode(s)
	default:
		return fmt.Errorf("unknown command %q", args[0])
	}
}
