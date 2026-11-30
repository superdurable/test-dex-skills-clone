package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"time"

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
	server := flag.String("server", "localhost:8801", "Dex FlowService address")
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		return errors.New("expected worker, start, decide, or get")
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: os.TempDir() + "/expense-claim-cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &ClaimFlow{payroll: fixedPayroll{}}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *server})
	if err != nil {
		return err
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: *server, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = worker.Stop(ctx)
		<-done
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err = worker.WaitPullRegistered(ctx); err != nil {
		return err
	}
	switch args[0] {
	case "worker":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		defer stop()
		fmt.Println("Worker ready")
		<-ctx.Done()
		return nil
	case "start":
		if len(args) != 6 {
			return errors.New("usage: start <number> <employee> <manager> <amount-cents> <description>")
		}
		amount, e := strconv.ParseInt(args[4], 10, 64)
		if e != nil || amount <= 0 {
			return errors.New("amount must be positive integer cents")
		}
		if strings.TrimSpace(args[1]) == "" || strings.TrimSpace(args[2]) == "" || strings.TrimSpace(args[3]) == "" || strings.TrimSpace(args[5]) == "" {
			return errors.New("claim fields must be nonempty")
		}
		c := ClaimInput{Number: args[1], Employee: args[2], Manager: args[3], AmountCents: amount, Description: args[5]}
		b, _ := json.Marshal(c)
		hash := sha256.Sum256(b)
		request := hex.EncodeToString(hash[:])
		id := flowID(c.Number)
		_, err = client.StartFlow(ctx, flow, id, c, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		if err != nil {
			return err
		}
		fmt.Println("Started", id)
		return nil
	case "decide":
		if len(args) < 4 || len(args) > 5 {
			return errors.New("usage: decide <number> <actor> <approve|reject> [comment]")
		}
		if args[3] != "approve" && args[3] != "reject" {
			return errors.New("decision must be approve or reject")
		}
		d := Decision{Actor: args[2], Approve: args[3] == "approve"}
		if len(args) == 5 {
			d.Comment = &args[4]
		}
		var result DecisionResult
		for {
			err = client.InvokeRPC(ctx, flowID(args[1]), flow.DecideClaim, d, &result)
			var conflict *dex.RPCLockConflictError
			if errors.As(err, &conflict) {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(100 * time.Millisecond):
					continue
				}
			}
			break
		}
		if err != nil {
			var closed *dex.FlowNotActiveOrNotFoundError
			if errors.As(err, &closed) {
				return errors.New("decision not accepted: claim is no longer active")
			}
			return fmt.Errorf("decision outcome may be unknown; read the claim: %w", err)
		}
		b, _ := json.Marshal(result)
		fmt.Println(string(b))
		if !result.Accepted {
			return errors.New("decision not accepted")
		}
		return nil
	case "get":
		if len(args) != 2 {
			return errors.New("usage: get <number>")
		}
		var c Claim
		result, e := client.GetAttributes(ctx, flowID(args[1]), dex.ReadAttribute(ClaimState, &c))
		if e != nil {
			return e
		}
		_ = result
		if c.Number == "" {
			return errors.New("claim is initializing")
		}
		if c.Status == "manager" && !time.Now().Before(c.Deadline) {
			c.Status = "finance-director"
		}
		b, e := json.MarshalIndent(c, "", "  ")
		if e != nil {
			return e
		}
		fmt.Println(string(b))
		return nil
	default:
		return errors.New("expected worker, start, decide, or get")
	}
}
func flowID(number string) string {
	h := sha256.Sum256([]byte(number))
	return "expense-claim-" + hex.EncodeToString(h[:])
}
