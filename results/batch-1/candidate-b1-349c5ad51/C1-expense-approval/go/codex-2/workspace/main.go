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
	"time"

	"github.com/google/uuid"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	if len(os.Args) < 2 {
		return errors.New("usage: expense worker | start CLAIM_JSON | decide CLAIM_NUMBER DECISION_JSON | get CLAIM_NUMBER")
	}
	addr := os.Getenv("DEX_ADDRESS")
	if addr == "" {
		addr = "127.0.0.1:8801"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: os.TempDir() + "/expense-cache-" + uuid.NewString(), MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &ExpenseClaimFlow{payroll: FixedPayroll{}}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return err
	}
	defer client.Close()
	if os.Args[1] == "worker" {
		worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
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
		fmt.Println("worker ready")
		sig, cancelSig := signal.NotifyContext(context.Background(), os.Interrupt)
		defer cancelSig()
		select {
		case err = <-done:
			return err
		case <-sig.Done():
		}
		stop, c := context.WithTimeout(context.Background(), 30*time.Second)
		defer c()
		err = worker.Stop(stop)
		return errors.Join(err, <-done)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch os.Args[1] {
	case "start":
		if len(os.Args) != 3 {
			return errors.New("start requires claim JSON")
		}
		var claim Claim
		if err := json.Unmarshal([]byte(os.Args[2]), &claim); err != nil {
			return err
		}
		if claim.Number == "" {
			return errors.New("claim number required")
		}
		encoded, _ := json.Marshal(claim)
		hash := sha256.Sum256(encoded)
		requestID := hex.EncodeToString(hash[:])
		id := "expense-" + claim.Number
		_, err = client.StartFlow(ctx, flow, id, claim, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		if err != nil {
			return err
		}
		fmt.Println(id)
		return nil
	case "get":
		if len(os.Args) != 3 {
			return errors.New("get requires claim number")
		}
		s, err := get(ctx, client, os.Args[2])
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(s)
	case "decide":
		if len(os.Args) != 4 {
			return errors.New("decide requires claim number and decision JSON")
		}
		var d Decision
		if err := json.Unmarshal([]byte(os.Args[3]), &d); err != nil {
			return err
		}
		d.ID = uuid.NewString()
		expected := "awaiting_manager"
		if d.Source == "finance_director" {
			expected = "awaiting_finance_director"
		} else if d.Source != "manager" {
			return errors.New("source must be manager or finance_director")
		}
		id := "expense-" + os.Args[2]
		var queued bool
		err = client.InvokeRPC(ctx, id, flow.SubmitDecision, d, &queued)
		if err != nil {
			var closed *dex.FlowNotActiveOrNotFoundError
			var closing *dex.FlowClosingError
			if !errors.As(err, &closed) && !errors.As(err, &closing) {
				return err
			}
			queued = false
		}
		if !queued {
			fmt.Println("decision not accepted")
			return nil
		}
		var current string
		err = client.WaitForAttributeMatch(ctx, id, stage, dex.AttributeMatchNotEqual(expected), &current, dex.WaitForAttributeOptions{})
		if err != nil {
			var closed *dex.FlowNotActiveOrNotFoundError
			if !errors.As(err, &closed) {
				return fmt.Errorf("decision outcome unknown; read claim state: %w", err)
			}
		}
		s, err := get(ctx, client, os.Args[2])
		if err != nil {
			return err
		}
		if s.Decision != nil && s.Decision.ID == d.ID {
			fmt.Println("decision accepted")
		} else {
			fmt.Println("decision not accepted")
		}
		return nil
	default:
		return errors.New("unknown command")
	}
}
func get(ctx context.Context, client *dex.Client, number string) (ClaimState, error) {
	var s ClaimState
	_, err := client.GetAttributes(ctx, "expense-"+number, dex.ReadAttribute(state, &s))
	return s, err
}
