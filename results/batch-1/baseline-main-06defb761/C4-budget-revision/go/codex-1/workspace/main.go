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
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func run() error {
	address := flag.String("server", "127.0.0.1:8801", "Dex server address")
	id := flag.String("id", "budget-demo", "unique round ID")
	file := flag.String("input", "example.json", "round JSON file")
	flag.Parse()
	raw, e := os.ReadFile(*file)
	if e != nil {
		return e
	}
	var in RoundInput
	if e = json.Unmarshal(raw, &in); e != nil {
		return e
	}
	seen := map[string]bool{}
	for _, a := range in.Adjustments {
		if a.Department == "" || seen[a.Department] {
			return errors.New("departments must be nonempty and unique")
		}
		seen[a.Department] = true
	}
	cache, e := blobcache.New(&blobcache.Config{Dir: os.TempDir() + "/budget-round-cache", MaxBytes: 1 << 28})
	if e != nil {
		return e
	}
	defer cache.Close()
	flow := &BudgetRoundFlow{}
	registry, e := dex.NewRegistry([]dex.Flow{flow})
	if e != nil {
		return e
	}
	client, e := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	if e != nil {
		return e
	}
	defer client.Close()
	worker, e := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: *address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 32}})
	if e != nil {
		return e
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
	if e = worker.WaitPullRegistered(ctx); e != nil {
		return e
	}
	canonical, _ := json.Marshal(in)
	hash := sha256.Sum256(canonical)
	requestID := hex.EncodeToString(hash[:])
	runID, e := client.StartFlow(ctx, flow, *id, in, dex.StartFlowOptions{IDReusePolicy: dex.IDReuseDisallow, RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}})
	if e != nil {
		return e
	}
	fmt.Printf("Started round %s, run %s\n", *id, runID)
	waitCtx, stop := context.WithTimeout(context.Background(), 24*time.Hour)
	defer stop()
	for {
		result, err := client.WaitForFlow(waitCtx, *id, dex.WaitForFlowOptions{})
		if err != nil {
			var timeout *dex.LongPollTimeoutError
			if errors.As(err, &timeout) {
				continue
			}
			return err
		}
		if result.Status != dex.FlowCompleted {
			return fmt.Errorf("round ended: %v %s", result.Status, result.ErrorMessage)
		}
		break
	}
	var b int64
	var outcomes []Outcome
	readCtx, end := context.WithTimeout(context.Background(), 30*time.Second)
	defer end()
	if _, e = client.GetAttributes(readCtx, *id, dex.ReadAttribute(balance, &b), dex.ReadAttribute(report, &outcomes)); e != nil {
		return e
	}
	out, _ := json.MarshalIndent(struct {
		Balance int64     `json:"balance"`
		Report  []Outcome `json:"report"`
	}{b, outcomes}, "", "  ")
	fmt.Println(string(out))
	return nil
}
func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
