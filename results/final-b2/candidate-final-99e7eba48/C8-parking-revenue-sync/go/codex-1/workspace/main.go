package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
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
	if len(os.Args) < 2 {
		return errors.New("usage: parking worker | start ID COUNT | now ID | skip ID | retry ID NUMBER | skip-failed ID NUMBER | state ID")
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: ".dex-cache", MaxBytes: 1 << 28})
	if err != nil {
		return err
	}
	defer cache.Close()
	flow := &ParkingAgreement{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer client.Close()
	if os.Args[1] == "worker" {
		worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 32}})
		if err != nil {
			return err
		}
		return worker.Start()
	}
	if len(os.Args) < 3 {
		return errors.New("missing agreement ID")
	}
	id := os.Args[2]
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	switch os.Args[1] {
	case "start":
		if len(os.Args) != 4 {
			return errors.New("start requires ID and COUNT")
		}
		count, err := strconv.Atoi(os.Args[3])
		if err != nil {
			return err
		}
		if count < 1 || count > 10000 {
			return errors.New("count must be between 1 and 10000")
		}
		request := "start:" + id
		_, err = client.StartFlow(ctx, flow, id, StartInput{count}, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow})
		return err
	case "now":
		return client.InvokeRPC(ctx, id, flow.ExportNow, nil, nil)
	case "skip":
		return client.InvokeRPC(ctx, id, flow.SkipNext, nil, nil)
	case "retry", "skip-failed":
		if len(os.Args) != 4 {
			return errors.New("decision requires ID and export NUMBER")
		}
		n, err := strconv.Atoi(os.Args[3])
		if err != nil {
			return err
		}
		decision := "retry"
		if os.Args[1] == "skip-failed" {
			decision = "skip"
		}
		var accepted bool
		if err = client.InvokeRPC(ctx, id, flow.ResolveExport, Resolution{n, decision}, &accepted); err != nil {
			return err
		}
		if !accepted {
			return errors.New("export is not awaiting a decision")
		}
		return nil
	case "state":
		var s State
		if _, err := client.GetAttributes(ctx, id, dex.ReadAttribute(state, &s)); err != nil {
			return err
		}
		b, err := json.MarshalIndent(s, "", "  ")
		if err == nil {
			fmt.Println(string(b))
		}
		return err
	default:
		return errors.New("unknown command")
	}
}
