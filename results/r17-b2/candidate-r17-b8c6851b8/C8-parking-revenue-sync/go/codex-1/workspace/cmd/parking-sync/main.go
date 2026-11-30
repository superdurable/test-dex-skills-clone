package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"parking-sync/agreement"
)

const usage = `Usage: parking-sync [--dex-address HOST:PORT] [--request-id ID] COMMAND

  worker
  start AGREEMENT_ID EXPORT_COUNT
  run-now AGREEMENT_ID
  skip-next AGREEMENT_ID
  retry AGREEMENT_ID EXPORT_NUMBER
  skip-failed AGREEMENT_ID EXPORT_NUMBER
  status AGREEMENT_ID`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) (err error) {
	flags := flag.NewFlagSet("parking-sync", flag.ContinueOnError)
	address := flags.String("dex-address", os.Getenv("DEX_ADDRESS"), "Dex gRPC address (default localhost:8801)")
	requestID := flags.String("request-id", "", "deduplication ID for a single operator command")
	flags.Usage = func() { fmt.Fprintln(flags.Output(), usage) }
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	args = flags.Args()
	if len(args) == 0 {
		return fmt.Errorf("%s", usage)
	}
	command := args[0]
	wantArgs := map[string]int{
		"worker": 1, "start": 3, "run-now": 2, "skip-next": 2,
		"retry": 3, "skip-failed": 3, "status": 2,
	}
	if len(args) != wantArgs[command] {
		return fmt.Errorf("%s", usage)
	}

	var number int
	if len(args) == 3 {
		number, err = strconv.Atoi(args[2])
		if err != nil || number < 1 {
			return fmt.Errorf("%s requires a positive integer", command)
		}
	}

	var services *agreement.Services
	if command == "worker" {
		services, err = agreement.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
	}
	flow := agreement.NewFlow(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cacheDir, err := os.MkdirTemp("", "parking-sync-cache-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, cache.Close()) }()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if command == "worker" {
		return runWorker(ctx, registry, cache, *address)
	}

	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, client.Close()) }()
	ctx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	id := args[1]
	out := json.NewEncoder(os.Stdout)
	out.SetIndent("", "  ")

	switch command {
	case "start":
		runID, err := flow.Start(ctx, client, id, number)
		if err != nil {
			return err
		}
		return out.Encode(struct {
			AgreementID string `json:"agreement_id"`
			RunID       string `json:"run_id"`
		}{AgreementID: id, RunID: runID})
	case "status":
		var state agreement.Status
		if err := client.InvokeRPC(ctx, id, flow.GetStatus, nil, &state); err != nil {
			return err
		}
		return out.Encode(state)
	}

	options := dex.RPCInvokeOptions{}
	if *requestID != "" {
		options.RequestID = requestID
	}
	var result agreement.ActionResult
	switch command {
	case "run-now":
		err = client.InvokeRPCWithOptions(ctx, id, flow.RunNextExport, nil, &result, options)
	case "skip-next":
		err = client.InvokeRPCWithOptions(ctx, id, flow.SkipNextExport, nil, &result, options)
	case "retry":
		err = client.InvokeRPCWithOptions(ctx, id, flow.RetryFailedExport, number, &result, options)
	case "skip-failed":
		err = client.InvokeRPCWithOptions(ctx, id, flow.SkipFailedExport, number, &result, options)
	}
	if err != nil {
		return err
	}
	return out.Encode(result)
}

func runWorker(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, address string) error {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	exited := make(chan error, 1)
	go func() { exited <- worker.Start() }()

	startCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startCtx)
	cancel()
	if err == nil {
		log.Printf("parking sync worker registered (PID %d)", os.Getpid())
		select {
		case err := <-exited:
			return err
		case <-ctx.Done():
		}
	}
	drainCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	stopErr := worker.Stop(drainCtx)
	select {
	case workerErr := <-exited:
		return errors.Join(err, stopErr, workerErr)
	case <-drainCtx.Done():
		return errors.Join(err, stopErr, drainCtx.Err())
	}
}
