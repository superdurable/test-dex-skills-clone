package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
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
	address := flag.String("server", "127.0.0.1:8801", "Dex server address")
	id := flag.String("id", "budget-demo", "unique round ID")
	inputFile := flag.String("input", "", "JSON round input; defaults to a demonstration")
	flag.Parse()
	input := RoundInput{InitialBalance: 1000, Adjustments: []Adjustment{{Department: "Sales", Amount: 100}, {Department: "Operations", Amount: 20, FailOpen: true}, {Department: "Marketing", Amount: 30, Obsolete: true}, {Department: "IT", Amount: 40, FailSave: true}, {Department: "Finance", Amount: -50}}}
	if *inputFile != "" {
		b, err := os.ReadFile(*inputFile)
		if err != nil {
			return err
		}
		if err = json.Unmarshal(b, &input); err != nil {
			return err
		}
	}
	seen := map[string]bool{}
	for _, a := range input.Adjustments {
		if a.Department == "" || seen[a.Department] {
			return errors.New("departments must be nonempty and unique")
		}
		seen[a.Department] = true
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &BudgetRound{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	if err != nil {
		return err
	}
	defer client.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: *address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 32}})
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
	err = worker.WaitPullRegistered(ctx)
	cancel()
	if err != nil {
		return err
	}
	requestID := "start-" + *id
	ctx, cancel = context.WithTimeout(context.Background(), 30*time.Second)
	runID, err := client.StartFlow(ctx, flow, *id, input, dex.StartFlowOptions{RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
	cancel()
	if err != nil {
		return err
	}
	fmt.Printf("Flow %s, run %s\n", *id, runID)
	ctx, cancel = context.WithTimeout(context.Background(), 48*time.Hour)
	defer cancel()
	var result dex.FlowResult
	for {
		result, err = client.WaitForFlow(ctx, *id, dex.WaitForFlowOptions{NeedsResults: true})
		var timeout *dex.LongPollTimeoutError
		if errors.As(err, &timeout) && ctx.Err() == nil {
			continue
		}
		if err != nil {
			return err
		}
		break
	}
	if result.Status != dex.FlowCompleted {
		return fmt.Errorf("round did not complete: %s", result.ErrorMessage)
	}
	var records []Outcome
	var finalBalance int64
	if _, err = client.GetAttributes(ctx, *id, dex.ReadAttribute(report, &records), dex.ReadAttribute(balance, &finalBalance)); err != nil {
		return err
	}
	output := struct {
		Balance int64     `json:"balance"`
		Report  []Outcome `json:"report"`
	}{finalBalance, records}
	data, err := json.MarshalIndent(output, "", "  ")
	if err != nil {
		return err
	}
	fmt.Println(string(data))
	return nil
}
