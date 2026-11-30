package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"parking-sync/internal/parking"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	server := os.Getenv("DEX_SERVER")
	if server == "" {
		server = "127.0.0.1:8801"
	}
	flags := flag.NewFlagSet("parking", flag.ContinueOnError)
	address := flags.String("server", server, "Dex gRPC address")
	cacheDir := flags.String("cache", ".parking-cache", "worker blob cache directory")
	requestID := flags.String("request-id", "", "reuse for the same mutating command after an uncertain result")
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), `Usage: parking [options] COMMAND
  worker
  start AGREEMENT_ID EXPORT_COUNT
  status AGREEMENT_ID
  run-now AGREEMENT_ID
  skip-next AGREEMENT_ID
  retry-failed AGREEMENT_ID EXPORT_NUMBER ROUND
  skip-failed AGREEMENT_ID EXPORT_NUMBER ROUND

Options must precede COMMAND.`)
		flags.PrintDefaults()
	}
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	args = flags.Args()
	if len(args) == 0 {
		flags.Usage()
		return errors.New("missing command")
	}

	command := args[0]
	requiredArgs := map[string]int{
		"worker": 0, "start": 2, "status": 1, "run-now": 1, "skip-next": 1,
		"retry-failed": 3, "skip-failed": 3,
	}
	count, known := requiredArgs[command]
	if !known || len(args)-1 != count || (count > 0 && strings.TrimSpace(args[1]) == "") {
		flags.Usage()
		return fmt.Errorf("invalid arguments for %q", command)
	}

	var services *parking.Services
	if command == "worker" {
		var err error
		services, err = parking.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
	}
	flow := parking.NewAgreement(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	if command == "worker" {
		return runWorker(ctx, registry, *address, *cacheDir)
	}

	// Commands use independent caches so they can run beside the worker and each other.
	dir, err := os.MkdirTemp(".", ".parking-controller-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	cache, err := blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 16 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	if err != nil {
		return err
	}
	defer client.Close()
	call, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	id := *requestID
	if id == "" {
		id = rand.Text()
	}
	return control(call, client, flow, command, args[1:], id)
}

func runWorker(ctx context.Context, registry *dex.Registry, address, dir string) error {
	cache, err := blobcache.New(&blobcache.Config{Dir: dir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return err
	}
	result := make(chan error, 1)
	go func() { result <- worker.Start() }()

	ready, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(ready)
	cancel()
	if err == nil {
		fmt.Fprintf(os.Stderr, "Parking worker connected to %s\n", address)
		select {
		case err = <-result:
			// Keep the same shutdown path if Start returned on its own.
			result <- err
			err = nil
		case <-ctx.Done():
		}
	}
	drain, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	err = errors.Join(err, worker.Stop(drain))
	select {
	case workerErr := <-result:
		return errors.Join(err, workerErr)
	case <-drain.Done():
		return errors.Join(err, drain.Err())
	}
}

func control(ctx context.Context, client *dex.Client, flow *parking.ParkingAgreement, command string, args []string, requestID string) error {
	id := args[0]
	switch command {
	case "start":
		count, err := positiveInt(args[1], "export count")
		if err != nil {
			return err
		}
		initial, err := dex.InitialAttribute(parking.Agreement, parking.AgreementState{
			ID: id, Total: count, Failures: make(map[int]parking.Failure),
		})
		if err != nil {
			return err
		}
		runID, err := client.StartFlow(ctx, flow, id, parking.StartInput{Exports: count}, dex.StartFlowOptions{
			IDReusePolicy: dex.IDReuseDisallow,
			Attributes:    []dex.InitialAttributeDef{initial},
			RequestID:     &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		if err != nil {
			return fmt.Errorf("start (request ID %s): %w", requestID, err)
		}
		return printJSON(map[string]string{"agreement_id": id, "run_id": runID, "request_id": requestID})
	case "status":
		info, err := client.DescribeFlow(ctx, id)
		if err != nil {
			return err
		}
		var state parking.AgreementState
		if _, err := client.GetAttributes(ctx, id, dex.ReadAttribute(parking.Agreement, &state)); err != nil {
			return err
		}
		if state.ID == "" {
			return fmt.Errorf("Flow %q has no parking agreement state", id)
		}
		return printJSON(struct {
			parking.AgreementState
			RunID    string `json:"run_id"`
			Status   string `json:"status"`
			Done     int    `json:"done"`
			InFlight int    `json:"in_flight"`
		}{state, info.RunID, info.Status.String(), state.Done(), state.Claimed - state.Done() - len(state.Failures)})
	case "run-now", "skip-next":
		return invoke(ctx, client, id, requestID, flow.OverrideNext, parking.OverrideInput{Skip: command == "skip-next"})
	case "retry-failed", "skip-failed":
		number, err := positiveInt(args[1], "export number")
		if err != nil {
			return err
		}
		round, err := positiveInt(args[2], "failure round")
		if err != nil {
			return err
		}
		return invoke(ctx, client, id, requestID, flow.ResolveFailed, parking.ResolveInput{
			ExportNumber: number, Round: round, Skip: command == "skip-failed",
		})
	}
	return fmt.Errorf("unknown command %q", command)
}

func invoke(ctx context.Context, client *dex.Client, id, requestID string, rpc, input any) error {
	var number int
	options := dex.RPCInvokeOptions{RequestID: &requestID}
	for {
		err := client.InvokeRPCWithOptions(ctx, id, rpc, input, &number, options)
		if err == nil {
			return printJSON(struct {
				ExportNumber int    `json:"export_number"`
				RequestID    string `json:"request_id"`
			}{number, requestID})
		}
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return fmt.Errorf("operator action (request ID %s): %w", requestID, err)
		}
		select {
		case <-time.After(100 * time.Millisecond):
		case <-ctx.Done():
			return fmt.Errorf("operator action (request ID %s): %w", requestID, ctx.Err())
		}
	}
}

func positiveInt(s, label string) (int, error) {
	n, err := strconv.Atoi(s)
	if err != nil || n < 1 {
		return 0, fmt.Errorf("%s must be a positive integer", label)
	}
	return n, nil
}

func printJSON(value any) error {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}
