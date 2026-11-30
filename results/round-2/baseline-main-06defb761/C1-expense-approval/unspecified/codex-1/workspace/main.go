package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Controller struct {
	client *dex.Client
	flow   *ClaimFlow
}

func flowID(number string) string {
	sum := sha256.Sum256([]byte(number))
	return "claim-" + hex.EncodeToString(sum[:])
}
func (c Controller) Start(ctx context.Context, claim Claim) (string, error) {
	if claim.Number == "" || claim.Employee == "" || claim.Manager == "" || claim.Description == "" || claim.AmountCents <= 0 {
		return "", errors.New("all claim fields are required and amount_cents must be positive")
	}
	s := ClaimState{Claim: claim, Status: "awaiting_manager"}
	if claim.AmountCents <= 50000 {
		s.Status = "approved"
	}
	initial, err := dex.InitialAttribute(State, s)
	if err != nil {
		return "", err
	}
	// The request ID fingerprints the complete payload: different submissions cannot be mistaken for retries.
	data, err := json.Marshal(claim)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	requestID := hex.EncodeToString(sum[:])
	id := flowID(claim.Number)
	_, err = c.client.StartFlow(ctx, c.flow, id, claim, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow, Attributes: []dex.InitialAttributeDef{initial}})
	return id, err
}
func (c Controller) Decide(ctx context.Context, number string, d Decision) (DecisionResult, error) {
	for {
		var out DecisionResult
		err := c.client.InvokeRPC(ctx, flowID(number), c.flow.DecideClaim, d, &out)
		var conflict *dex.RPCLockConflictError
		if errors.As(err, &conflict) {
			select {
			case <-ctx.Done():
				return out, ctx.Err()
			case <-time.After(50 * time.Millisecond):
				continue
			}
		}
		var inactive *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if errors.As(err, &inactive) || errors.As(err, &closing) {
			s, readErr := c.Get(ctx, number)
			if readErr != nil {
				return out, readErr
			}
			return DecisionResult{Reason: "decision not accepted: claim is " + s.Status}, nil
		}
		return out, err
	}
}
func (c Controller) Get(ctx context.Context, number string) (ClaimState, error) {
	var s ClaimState
	_, err := c.client.GetAttributes(ctx, flowID(number), dex.ReadAttribute(State, &s))
	return s, err
}
func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: go run . <server-address> start '<claim-json>' | decide <claim-number> '<decision-json>' | get <claim-number>")
		os.Exit(2)
	}
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	cache, err := blobcache.New(&blobcache.Config{Dir: ".dex-cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &ClaimFlow{Payroll: FixedPayroll{}}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: os.Args[1]})
	if err != nil {
		return err
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: os.Args[1], Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err = worker.WaitPullRegistered(ctx); err != nil {
		return err
	}
	defer func() {
		stop, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = worker.Stop(stop)
		<-done
	}()
	c := Controller{client, flow}
	var output any
	switch os.Args[2] {
	case "serve":
		signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		select {
		case <-signalCtx.Done():
			return nil
		case err := <-done:
			done <- err
			return err
		}
	case "start":
		if len(os.Args) != 4 {
			return errors.New("start needs claim JSON")
		}
		var x Claim
		if err = json.Unmarshal([]byte(os.Args[3]), &x); err != nil {
			return err
		}
		output, err = c.Start(ctx, x)
	case "decide":
		if len(os.Args) != 5 {
			return errors.New("decide needs claim number and decision JSON")
		}
		var d Decision
		if err = json.Unmarshal([]byte(os.Args[4]), &d); err != nil {
			return err
		}
		output, err = c.Decide(ctx, os.Args[3], d)
	case "get":
		if len(os.Args) != 4 {
			return errors.New("get needs claim number")
		}
		output, err = c.Get(ctx, os.Args[3])
	default:
		return errors.New("unknown command")
	}
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(output)
}
