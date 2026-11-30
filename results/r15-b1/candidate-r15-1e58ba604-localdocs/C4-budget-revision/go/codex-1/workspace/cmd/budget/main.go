package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"

	"regional-budget/budget"
)

const usage = "usage: budget [-server address] [-slots count] worker | start <input.json|-> | status <quarter> | report <quarter> | wait <quarter>"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) (err error) {
	serverDefault := os.Getenv("DEX_SERVER_ADDRESS")
	if serverDefault == "" {
		serverDefault = "127.0.0.1:8801"
	}
	flags := flag.NewFlagSet("budget", flag.ContinueOnError)
	flags.Usage = func() {
		fmt.Fprintln(flags.Output(), usage)
		flags.PrintDefaults()
	}
	address := flags.String("server", serverDefault, "Dex FlowService address")
	slots := flags.Int("slots", 256, "maximum concurrent Step attempts per worker")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	command := flags.Arg(0)
	switch command {
	case "worker":
		if flags.NArg() != 1 || *slots < 1 {
			return errors.New(usage)
		}
	case "start", "status", "report", "wait":
		if flags.NArg() != 2 {
			return errors.New(usage)
		}
	default:
		return errors.New(usage)
	}

	var services *budget.Services
	if command == "worker" {
		services, err = budget.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
	}
	flow := budget.NewRegionalBudgetRound(services)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cacheDir, err := os.MkdirTemp(".", ".budget-cache-")
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(cacheDir)) }()
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 32 << 20})
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, cache.Close()) }()

	if command == "worker" {
		return runWorker(ctx, registry, cache, *address, *slots)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: *address})
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, client.Close()) }()
	return control(ctx, client, flow, command, flags.Arg(1))
}

func runWorker(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, address string, slots int) error {
	noReservedRPCSlots := 0
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull: &dex.PullWorkerOptions{
			MaxConcurrentTasks: slots,
			MinOpenSlots:       min(16, slots),
			ReservedRPCTasks:   &noReservedRPCSlots,
		},
	})
	if err != nil {
		return err
	}
	result := make(chan error, 1)
	go func() { result <- worker.Start() }()
	readyCtx, cancelReady := context.WithTimeout(ctx, 30*time.Second)
	readyErr := worker.WaitPullRegistered(readyCtx)
	cancelReady()

	var runErr error
	if readyErr == nil {
		fmt.Fprintln(os.Stderr, "Budget worker ready")
		select {
		case runErr = <-result:
		case <-ctx.Done():
		}
	} else if ctx.Err() == nil {
		runErr = readyErr
	}

	stopCtx, cancelStop := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelStop()
	return errors.Join(runErr, worker.Stop(stopCtx))
}

func control(ctx context.Context, client *dex.Client, flow *budget.RegionalBudgetRound, command, arg string) error {
	if command == "start" {
		ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return start(ctx, client, flow, arg)
	}
	flowID, err := budget.FlowID(arg)
	if err != nil {
		return err
	}
	if command == "wait" {
		if err := waitForReport(ctx, client, flowID); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if command == "status" {
		return status(ctx, client, flowID)
	}
	var report budget.Report
	result, err := client.GetAttributes(ctx, flowID, dex.ReadAttribute(budget.FinalReport, &report))
	if err != nil {
		return err
	}
	if !result.IsSet(budget.FinalReport) {
		return fmt.Errorf("report for %s is unavailable; run status to check its progress", arg)
	}
	return printJSON(report)
}

func start(ctx context.Context, client *dex.Client, flow *budget.RegionalBudgetRound, path string) error {
	input, err := readRound(path)
	if err != nil {
		return err
	}
	if err := input.Validate(); err != nil {
		return err
	}
	flowID, err := budget.FlowID(input.Quarter)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return err
	}
	requestID := fmt.Sprintf("start-%x", sha256.Sum256(encoded))
	submission, err := dex.InitialAttribute(budget.SubmittedRound, input)
	if err != nil {
		return err
	}
	runID, err := client.StartFlow(ctx, flow, flowID, input, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		Attributes:     []dex.InitialAttributeDef{submission},
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	if err != nil {
		return fmt.Errorf("start %s: %w", input.Quarter, err)
	}
	return printJSON(map[string]string{"quarter": input.Quarter, "flow_id": flowID, "run_id": runID})
}

func readRound(path string) (budget.Round, error) {
	var input budget.Round
	var reader io.Reader = os.Stdin
	if path != "-" {
		file, err := os.Open(path)
		if err != nil {
			return input, err
		}
		defer file.Close()
		reader = file
	}
	decoder := json.NewDecoder(reader)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil {
		return input, fmt.Errorf("read round input: %w", err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return input, errors.New("expected one JSON round")
	}
	return input, nil
}

func waitForReport(ctx context.Context, client *dex.Client, flowID string) error {
	for {
		pollCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		result, err := client.WaitForFlow(pollCtx, flowID, dex.WaitForFlowOptions{})
		pollDeadline := errors.Is(pollCtx.Err(), context.DeadlineExceeded)
		cancel()
		var pollTimeout *dex.LongPollTimeoutError
		if errors.As(err, &pollTimeout) || (err != nil && pollDeadline && ctx.Err() == nil) {
			continue
		}
		if err != nil {
			return err
		}
		if result.Status != dex.FlowCompleted {
			return fmt.Errorf("round %s: %s", result.Status, result.ErrorMessage)
		}
		return nil
	}
}

func status(ctx context.Context, client *dex.Client, flowID string) error {
	info, err := client.DescribeFlow(ctx, flowID)
	if err != nil {
		return err
	}
	var input budget.Round
	if _, err := client.GetAttributes(ctx, flowID, dex.ReadAttribute(budget.SubmittedRound, &input)); err != nil {
		return err
	}
	states := make([]budget.DepartmentState, len(input.Adjustments))
	var report budget.Report
	reads := []dex.AttributeRead{dex.ReadAttribute(budget.FinalReport, &report)}
	for index, adjustment := range input.Adjustments {
		states[index] = budget.PendingApproval(adjustment)
		reads = append(reads, dex.ReadAttributeMapInstance(budget.Progress, strconv.Itoa(index), &states[index]))
	}
	attrs, err := client.GetAttributes(ctx, flowID, reads...)
	if err != nil {
		return err
	}
	var final *budget.Report
	if attrs.IsSet(budget.FinalReport) {
		final = &report
	}
	return printJSON(struct {
		FlowID      string                   `json:"flow_id"`
		RunID       string                   `json:"run_id"`
		Status      string                   `json:"status"`
		Departments []budget.DepartmentState `json:"departments"`
		Report      *budget.Report           `json:"report,omitempty"`
	}{FlowID: flowID, RunID: info.RunID, Status: info.Status.String(), Departments: states, Report: final})
}

func printJSON(value any) error {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}
