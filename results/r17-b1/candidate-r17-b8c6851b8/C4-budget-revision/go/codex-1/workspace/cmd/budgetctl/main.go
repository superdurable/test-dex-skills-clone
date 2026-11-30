package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"text/tabwriter"
	"time"

	"budget-revision/revision"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const usage = `Usage:
  budgetctl worker
  budgetctl start ROUND.json
  budgetctl status [RUN_ID]
  budgetctl report [RUN_ID]

DEX_ADDRESS selects the Dex server (default 127.0.0.1:8801).
The worker calls the services at DEX_TEST_SERVICES_URL.
Status and report default to the latest round.`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" {
		fmt.Println(usage)
		return nil
	}

	flow := &revision.BudgetRevisionFlow{}
	var round revision.Round
	var err error
	switch args[0] {
	case "worker":
		if len(args) != 1 {
			return errors.New(usage)
		}
		flow.Services, err = revision.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
	case "start":
		if len(args) != 2 {
			return errors.New(usage)
		}
		round, err = readRound(args[1])
	case "status", "report":
		if len(args) > 2 {
			return errors.New(usage)
		}
	default:
		return errors.New(usage)
	}
	if err != nil {
		return err
	}

	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cacheDir, err := os.MkdirTemp(".", ".budget-cache-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(cacheDir)
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()

	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	if args[0] == "worker" {
		return runWorker(ctx, registry, cache, address)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return err
	}
	defer client.Close()

	switch args[0] {
	case "start":
		return start(ctx, client, flow, round)
	case "status", "report":
		runID := ""
		if len(args) == 2 {
			runID = args[1]
		}
		return readState(ctx, client, runID, args[0] == "report")
	}
	return errors.New(usage)
}

func readRound(path string) (revision.Round, error) {
	var round revision.Round
	file, err := os.Open(path)
	if err != nil {
		return round, err
	}
	defer file.Close()
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&round); err != nil {
		return round, err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return round, fmt.Errorf("expected one JSON round in %s", path)
	}
	return round, round.Validate()
}

func runWorker(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, address string) error {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull: &dex.PullWorkerOptions{
			MaxConcurrentTasks:             revision.MaxDepartments + 2,
			StopOnPermanentStreamRejection: true,
		},
	})
	if err != nil {
		return err
	}
	workerResult := make(chan error, 1)
	registered := make(chan error, 1)
	go func() { workerResult <- worker.Start() }()
	startCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	go func() { registered <- worker.WaitPullRegistered(startCtx) }()
	var runErr error
	select {
	case runErr = <-workerResult:
		workerResult = nil
	case runErr = <-registered:
		if runErr == nil {
			fmt.Fprintf(os.Stderr, "Budget revision worker ready at %s\n", address)
			select {
			case runErr = <-workerResult:
				workerResult = nil
			case <-ctx.Done():
			}
		}
	}
	drain, stop := context.WithTimeout(context.Background(), 35*time.Second)
	defer stop()
	stopErr := worker.Stop(drain)
	if workerResult != nil {
		select {
		case err := <-workerResult:
			runErr = errors.Join(runErr, err)
		case <-drain.Done():
			runErr = errors.Join(runErr, drain.Err())
		}
	}
	return errors.Join(runErr, stopErr)
}

func start(ctx context.Context, client *dex.Client, flow *revision.BudgetRevisionFlow, round revision.Round) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	requestID := fmt.Sprintf("budget-round-%x", sha256.Sum256([]byte(round.Label)))
	runID, err := client.StartFlow(ctx, flow, revision.FlowID, round, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	if err != nil {
		return fmt.Errorf("start round %q: %w", round.Label, err)
	}
	fmt.Println(runID)
	return nil
}

func readState(ctx context.Context, client *dex.Client, runID string, final bool) error {
	readCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var info dex.FlowInfo
	var err error
	if runID == "" {
		info, err = client.DescribeFlow(readCtx, revision.FlowID)
	} else {
		info, err = client.DescribeFlowRun(readCtx, revision.FlowID, runID)
	}
	if err != nil {
		return err
	}

	if final && info.Status == dex.FlowRunning {
		info.Status, err = waitForRound(ctx, client, info.RunID)
		if err != nil {
			return err
		}
		// The report command may have waited longer than the status read deadline.
		var cancelRead context.CancelFunc
		readCtx, cancelRead = context.WithTimeout(ctx, 30*time.Second)
		defer cancelRead()
	}
	if final && info.Status != dex.FlowCompleted {
		return fmt.Errorf("round %s ended with Dex status %s", info.RunID, info.Status)
	}

	var report revision.Report
	result, err := client.GetFlowRunAttributes(readCtx, revision.FlowID, info.RunID, dex.ReadAttribute(revision.RoundReport, &report))
	if err != nil {
		return err
	}
	if final {
		if !result.IsSet(revision.RoundReport) || report.Remaining != 0 {
			return fmt.Errorf("round %s has no complete report", info.RunID)
		}
		return printReport(report, info.RunID)
	}
	state := struct {
		RunID  string           `json:"run_id"`
		Status string           `json:"status"`
		Report *revision.Report `json:"report"`
	}{RunID: info.RunID, Status: info.Status.String()}
	if result.IsSet(revision.RoundReport) {
		state.Report = &report
	}
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(state)
}

func waitForRound(ctx context.Context, client *dex.Client, runID string) (dex.FlowStatus, error) {
	for {
		result, err := client.WaitForFlow(ctx, revision.FlowID, dex.WaitForFlowOptions{RunID: runID})
		var pollTimeout *dex.LongPollTimeoutError
		if errors.As(err, &pollTimeout) {
			continue
		}
		return result.Status, err
	}
}

func printReport(report revision.Report, runID string) error {
	fmt.Printf("Budget revision round %s (%s)\n\n", report.Label, runID)
	table := tabwriter.NewWriter(os.Stdout, 0, 0, 3, ' ', 0)
	fmt.Fprintln(table, "DEPARTMENT\tOUTCOME\tAPPLY STARTED (UTC)\tAPPLY FINISHED (UTC)\tFAILED STAGE")
	for _, row := range report.Departments {
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", row.Department, row.Outcome,
			formatTime(row.ApplyStartedAt), formatTime(row.ApplyFinishedAt), row.FailedStage)
	}
	return table.Flush()
}

func formatTime(value *time.Time) string {
	if value == nil {
		return "—"
	}
	return value.UTC().Format(time.RFC3339Nano)
}
