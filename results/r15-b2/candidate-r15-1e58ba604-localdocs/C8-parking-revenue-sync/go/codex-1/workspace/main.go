package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"parking-sync/agreement"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const usage = `Usage: parking-sync worker
       parking-sync start AGREEMENT_ID EXPORT_COUNT
       parking-sync state AGREEMENT_ID
       parking-sync (run-now|skip-next) AGREEMENT_ID EXPORT_NUMBER
       parking-sync (retry-failed|skip-failed) AGREEMENT_ID EXPORT_NUMBER ROUND

DEX_SERVER_ADDRESS defaults to 127.0.0.1:8801.
Worker configuration requires DEX_TEST_SERVICES_URL.`

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Println(usage)
		return nil
	}
	if len(args) == 0 {
		return errors.New(usage)
	}
	command := args[0]
	counts := map[string]int{
		"worker": 1, "start": 3, "state": 2, "run-now": 3, "skip-next": 3,
		"retry-failed": 4, "skip-failed": 4,
	}
	if len(args) != counts[command] {
		return errors.New(usage)
	}

	var services *agreement.Services
	if command == "worker" {
		var err error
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
	cacheDir, err := os.MkdirTemp(".", ".parking-sync-cache-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}

	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if command == "worker" {
		return serveWorker(signalCtx, registry, cache, address)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer client.Close()
	ctx, cancel := context.WithTimeout(signalCtx, 30*time.Second)
	defer cancel()
	return control(ctx, client, flow, command, args[1:])
}

func serveWorker(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, address string) (err error) {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32, StopOnPermanentStreamRejection: true},
	})
	if err != nil {
		return err
	}
	result := make(chan error, 1)
	go func() { result <- worker.Start() }()

	defer func() {
		drain, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		err = errors.Join(err, worker.Stop(drain))
		select {
		case workerErr := <-result:
			err = errors.Join(err, workerErr)
		case <-drain.Done():
			err = errors.Join(err, drain.Err())
		}
	}()

	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(readyCtx); err != nil {
		return err
	}
	fmt.Fprintln(os.Stderr, "Parking sync worker ready")
	select {
	case <-ctx.Done():
	case workerErr := <-result:
		result <- workerErr
	}
	return nil
}

func control(ctx context.Context, client *dex.Client, flow *agreement.ParkingSyncAgreement, command string, args []string) error {
	id := args[0]
	if command == "state" {
		return showState(ctx, client, id)
	}
	number, err := positiveInteger(args[1])
	if err != nil {
		return err
	}
	switch command {
	case "start":
		requestID := fmt.Sprintf("parking/start/%d", number)
		runID, err := client.StartFlow(ctx, flow, id, agreement.StartInput{ExportCount: number}, dex.StartFlowOptions{
			IDReusePolicy:  dex.IDReuseDisallow,
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		if err != nil {
			return err
		}
		return writeJSON(map[string]string{"agreement_id": id, "run_id": runID})
	case "run-now", "skip-next":
		var reply agreement.ScheduledAction
		input := agreement.ScheduleCommand{Number: number, Skip: command == "skip-next"}
		if err := invoke(ctx, client, id, flow.ChangeNextExport, input, &reply, fmt.Sprintf("parking/%s/%d", command, number)); err != nil {
			return err
		}
		return writeJSON(reply)
	case "retry-failed", "skip-failed":
		round, err := positiveInteger(args[2])
		if err != nil {
			return err
		}
		var reply agreement.RecoveryCommand
		input := agreement.RecoveryCommand{Number: number, Round: round, Skip: command == "skip-failed"}
		if err := invoke(ctx, client, id, flow.ResolveFailedExport, input, &reply, fmt.Sprintf("parking/%s/%d/%d", command, number, round)); err != nil {
			return err
		}
		return writeJSON(reply)
	}
	return errors.New(usage)
}

func invoke(ctx context.Context, client *dex.Client, id string, method, input, reply any, requestID string) error {
	options := dex.RPCInvokeOptions{RequestID: &requestID}
	for {
		err := client.InvokeRPCWithOptions(ctx, id, method, input, reply, options)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func positiveInteger(raw string) (int, error) {
	number, err := strconv.Atoi(raw)
	if err != nil || number < 1 {
		return 0, fmt.Errorf("expected a positive integer, got %q", raw)
	}
	return number, nil
}

func showState(ctx context.Context, client *dex.Client, id string) error {
	info, err := client.DescribeFlow(ctx, id)
	if err != nil {
		return err
	}
	var state agreement.AgreementState
	read, err := client.GetAttributes(ctx, id, dex.ReadAttribute(agreement.State, &state))
	if err != nil {
		return err
	}
	view := struct {
		AgreementID string `json:"agreement_id"`
		RunID       string `json:"run_id"`
		Status      string `json:"status"`
		*agreement.AgreementState
	}{AgreementID: id, RunID: info.RunID, Status: info.Status.String()}
	if read.IsSet(agreement.State) {
		view.AgreementState = &state
	}
	return writeJSON(view)
}

func writeJSON(value any) error {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}
