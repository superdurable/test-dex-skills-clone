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

	"budgetround/budget"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

func run() error {
	addr := flag.String("address", "localhost:8801", "Dex server address")
	id := flag.String("id", "", "unique round ID")
	inputPath := flag.String("input", "", "JSON round input file")
	flag.Parse()
	if *id == "" || *inputPath == "" {
		return errors.New("-id and -input are required")
	}
	data, err := os.ReadFile(*inputPath)
	if err != nil {
		return err
	}
	var input budget.RoundInput
	if err = json.Unmarshal(data, &input); err != nil {
		return err
	}
	if len(input.Adjustments) > 100 {
		return errors.New("at most 100 departments per round")
	}
	seen := map[string]bool{}
	for _, a := range input.Adjustments {
		if a.Department == "" || seen[a.Department] {
			return errors.New("department names must be nonempty and unique")
		}
		seen[a.Department] = true
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: os.TempDir() + "/budget-round-cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &budget.BudgetRoundFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *addr})
	if err != nil {
		return err
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: *addr, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 128}})
	if err != nil {
		return err
	}
	workerResult := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = worker.Stop(ctx)
		<-workerResult
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	err = worker.WaitPullRegistered(ctx)
	cancel()
	if err != nil {
		return err
	}
	canonical, err := json.Marshal(input)
	if err != nil {
		return err
	}
	hash := sha256.Sum256(canonical)
	requestID := hex.EncodeToString(hash[:])
	ctx, cancel = context.WithTimeout(context.Background(), 30*time.Second)
	runID, err := client.StartFlow(ctx, flow, *id, input, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
	cancel()
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Flow %s run %s started\n", *id, runID)
	ctx, cancel = context.WithTimeout(context.Background(), 24*time.Hour)
	defer cancel()
	for {
		result, err := client.WaitForFlow(ctx, *id, dex.WaitForFlowOptions{})
		var longPoll *dex.LongPollTimeoutError
		if errors.As(err, &longPoll) {
			continue
		}
		if err != nil {
			return err
		}
		if result.Status != dex.FlowCompleted {
			return fmt.Errorf("round ended: %v: %s", result.Status, result.ErrorMessage)
		}
		break
	}
	var report budget.Report
	read, err := client.GetAttributes(ctx, *id, dex.ReadAttribute(budget.FinalReport, &report))
	if err != nil {
		return err
	}
	if !read.IsSet(budget.FinalReport) {
		return errors.New("round ended without report")
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(report)
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
