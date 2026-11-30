package budgetround

import (
	"context"
	"errors"
	"os"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller is the Client side: start a round and read its state. It runs no Steps.
type Controller struct {
	Flow   *BudgetRevisionRoundFlow
	Client *dex.Client
	cache  *blobcache.Cache
}

// Application is a Controller plus a pull Worker, with the given services.
type Application struct {
	*Controller
	worker       *dex.Worker
	workerResult chan error
}

// StartClientOnly builds a Controller without a Worker. The services are never
// called from this process, so none are needed.
func StartClientOnly(serverAddress string) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: mustTempDir(), MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewBudgetRevisionRoundFlow(nil, nil)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: serverAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	return &Controller{Flow: flow, Client: client, cache: cache}, nil
}

func (c *Controller) Close() error { return errors.Join(c.Client.Close(), c.cache.Close()) }

func mustTempDir() string {
	dir, err := os.MkdirTemp("", "budgetround-")
	if err != nil {
		panic(err)
	}
	return dir
}

// StartApplication starts a pull Worker and a Client against the Dex Server.
func StartApplication(serverAddress, cacheDir string, approvals ApprovalService, sheet SpreadsheetService) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewBudgetRevisionRoundFlow(approvals, sheet)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: serverAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: serverAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &Application{Controller: &Controller{Flow: flow, Client: client, cache: cache}, worker: worker, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// WorkerFailed reports a Worker that stopped on its own.
func (app *Application) WorkerFailed() <-chan error { return app.workerResult }

// Stop drains the Worker, then closes the Client and cache.
func (app *Application) Stop(ctx context.Context) error {
	stopErr := app.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-app.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, app.Close())
}

// FlowID is the stable Flow identity of a round.
func FlowID(roundID string) string { return "budget-round-" + roundID }

// StartRound starts a round idempotently: a retry with the same round ID
// returns the existing run and never starts a second one.
func (app *Controller) StartRound(ctx context.Context, input RoundInput) (string, error) {
	requestID := "start-" + input.RoundID
	return app.Client.StartFlow(ctx, app.Flow, FlowID(input.RoundID), input, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
}

// ReadOutcomes reads the outcomes recorded so far.
func (app *Controller) ReadOutcomes(ctx context.Context, roundID string) ([]DepartmentOutcome, error) {
	var rows []DepartmentOutcome
	err := app.Client.InvokeRPC(ctx, FlowID(roundID), app.Flow.GetRoundOutcomes, nil, &rows)
	return rows, err
}

// ReadStatusAndReport reads the committed status and report text, which also
// works after the round has closed.
func (app *Controller) ReadStatusAndReport(ctx context.Context, roundID string) (status, report string, err error) {
	_, err = app.Client.GetAttributes(ctx, FlowID(roundID),
		dex.ReadAttribute(RoundStatus, &status), dex.ReadAttribute(RoundReportText, &report))
	return
}

// WaitForReport waits for the round to end and returns its report.
func (app *Controller) WaitForReport(ctx context.Context, roundID string) (*RoundReport, error) {
	for {
		result, err := app.Client.WaitForFlow(ctx, FlowID(roundID), dex.WaitForFlowOptions{NeedsResults: true})
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if result.Status != dex.FlowCompleted {
			return nil, errors.New("round did not complete: " + result.ErrorMessage)
		}
		var report RoundReport
		if err := result.DecodeSingleOutput(&report); err != nil {
			return nil, err
		}
		return &report, nil
	}
}
