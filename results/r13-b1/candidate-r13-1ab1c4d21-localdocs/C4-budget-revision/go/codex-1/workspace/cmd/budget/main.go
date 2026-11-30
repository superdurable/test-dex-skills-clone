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
	"regexp"
	"syscall"
	"time"

	"budgetrevision/revision"

	"github.com/google/uuid"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const usage = `usage:
  budget worker
  budget start ROUND_ID ADJUSTMENTS_JSON_FILE
  budget state ROUND_ID
  budget wait ROUND_ID

Use - as the input filename to read the adjustment list from stdin.
Set DEX_ADDRESS to the Dex gRPC address (default 127.0.0.1:8801).
Set DEX_TEST_SERVICES_URL for the worker.`

var validRoundID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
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
	switch args[0] {
	case "worker":
		if len(args) != 1 {
			return errors.New(usage)
		}
	case "start":
		if len(args) != 3 {
			return errors.New(usage)
		}
	case "state", "wait":
		if len(args) != 2 {
			return errors.New(usage)
		}
	default:
		return errors.New(usage)
	}

	var flowID string
	if args[0] != "worker" {
		if !validRoundID.MatchString(args[1]) {
			return errors.New("ROUND_ID must contain 1 to 80 letters, digits, dots, underscores or hyphens and start with a letter or digit")
		}
		flowID = "regional-budget-" + args[1]
	}

	address := os.Getenv("DEX_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	var credential dex.Credential
	if path := os.Getenv("DEX_CREDENTIAL_FILE"); path != "" {
		fileCredential, err := dex.FileCredential(path)
		if err != nil {
			return err
		}
		credential = fileCredential
	}

	flow := &revision.RoundFlow{}
	if args[0] == "worker" {
		services, err := revision.NewServices(os.Getenv("DEX_TEST_SERVICES_URL"))
		if err != nil {
			return err
		}
		flow.Services = services
	}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	cacheDir := os.Getenv("BUDGET_CACHE_DIR")
	if cacheDir == "" {
		cacheDir = ".budget-cache"
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return err
	}
	defer cache.Close()

	if args[0] == "worker" {
		return serveWorker(ctx, registry, cache, address, credential)
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{
		FlowServiceAddress: address,
		Credential:         credential,
	})
	if err != nil {
		return err
	}
	defer client.Close()

	switch args[0] {
	case "start":
		return start(ctx, client, flow, flowID, args[2])
	case "state":
		return state(ctx, client, flowID)
	case "wait":
		return wait(ctx, client, flowID)
	}
	return errors.New(usage)
}

func serveWorker(ctx context.Context, registry *dex.Registry, cache *blobcache.Cache, address string, credential dex.Credential) error {
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Credential:         credential,
		Pull: &dex.PullWorkerOptions{
			AppWorkerID:        "budget-" + uuid.NewString(),
			TaskQueue:          revision.TaskQueue,
			MaxConcurrentTasks: revision.MaxDepartments + 2,
			MinOpenSlots:       8,
		},
	})
	if err != nil {
		return err
	}
	results := make(chan error, 1)
	go func() { results <- worker.Start() }()

	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()

	var runErr error
	var exited bool
	if err == nil {
		fmt.Fprintln(os.Stderr, "Budget worker registered with Dex at", address)
		select {
		case runErr = <-results:
			exited = true
		case <-ctx.Done():
		}
	}
	drain, cancelDrain := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancelDrain()
	stopErr := worker.Stop(drain)
	if !exited {
		select {
		case runErr = <-results:
		case <-drain.Done():
			runErr = drain.Err()
		}
	}
	return errors.Join(err, runErr, stopErr)
}

func start(ctx context.Context, client *dex.Client, flow *revision.RoundFlow, flowID, file string) error {
	var input io.Reader = os.Stdin
	if file != "-" {
		f, err := os.Open(file)
		if err != nil {
			return err
		}
		defer f.Close()
		input = f
	}
	decoder := json.NewDecoder(input)
	decoder.DisallowUnknownFields()
	var round revision.RoundInput
	if err := decoder.Decode(&round.Adjustments); err != nil {
		return fmt.Errorf("read adjustment list: %w", err)
	}
	var extra json.RawMessage
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("expected a single JSON adjustment list")
	}
	if err := round.Validate(); err != nil {
		return err
	}
	payload, err := json.Marshal(round)
	if err != nil {
		return err
	}
	requestID := fmt.Sprintf("%x", sha256.Sum256(payload))
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	runID, err := client.StartFlow(callCtx, flow, flowID, round, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      &requestID,
		TaskQueue:      revision.TaskQueue,
	})
	if err != nil {
		return err
	}
	return printJSON(struct {
		FlowID string `json:"flow_id"`
		RunID  string `json:"run_id"`
	}{flowID, runID})
}

func state(ctx context.Context, client *dex.Client, flowID string) error {
	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var report revision.Report
	result, err := client.GetAttributes(callCtx, flowID, dex.ReadAttribute(revision.RoundReport, &report))
	if err != nil {
		return err
	}
	if !result.IsSet(revision.RoundReport) {
		return printJSON(map[string]string{"status": "initializing"})
	}
	return printJSON(report)
}

func wait(ctx context.Context, client *dex.Client, flowID string) error {
	for {
		result, err := client.WaitForFlow(ctx, flowID, dex.WaitForFlowOptions{NeedsResults: true})
		var pollTimeout *dex.LongPollTimeoutError
		if errors.As(err, &pollTimeout) {
			continue
		}
		if err != nil {
			return err
		}
		if result.Status != dex.FlowCompleted {
			return fmt.Errorf("round %s ended with status %s: %s", flowID, result.Status, result.ErrorMessage)
		}
		var report revision.Report
		if err := result.DecodeSingleOutput(&report); err != nil {
			return err
		}
		return printJSON(report)
	}
}

func printJSON(value any) error {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	return encoder.Encode(value)
}
