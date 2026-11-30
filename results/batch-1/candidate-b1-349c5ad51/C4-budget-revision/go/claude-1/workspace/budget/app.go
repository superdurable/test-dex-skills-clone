package budget

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Application is a Worker and a Client over one Registry.
type Application struct {
	Client       *dex.Client
	Flow         *BudgetRevisionFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

// StartApplication starts the Worker and Client and waits for registration.
func StartApplication(serverAddress, cacheDir string, approvals ApprovalService, spreadsheets SpreadsheetService) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewBudgetRevisionFlow(approvals, spreadsheets)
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
	app := &Application{Client: client, Flow: flow, cache: cache, worker: worker, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()

	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// Stop drains the Worker, then closes the Client and cache.
func (app *Application) Stop(ctx context.Context) error {
	stopErr := app.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-app.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, app.Client.Close(), app.cache.Close())
}

// StartRound starts one revision round. The round ID is the business
// identity: starting the same round ID again returns without a second run.
func (app *Application) StartRound(ctx context.Context, roundID string, input RoundInput) error {
	requestID := "start-" + roundID
	_, err := app.Client.StartFlow(ctx, app.Flow, "budget-round-"+roundID, input, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

// RoundState is what the controller reads.
type RoundState struct {
	Status string
	Report string
}

// ReadRoundState reads the committed round attributes (also after close).
func (app *Application) ReadRoundState(ctx context.Context, roundID string) (RoundState, error) {
	var state RoundState
	_, err := app.Client.GetAttributes(ctx, "budget-round-"+roundID,
		dex.ReadAttribute(RoundStatus, &state.Status),
		dex.ReadAttribute(RoundReportText, &state.Report))
	return state, err
}

// WaitForReport waits for the round to end and returns its structured report.
func (app *Application) WaitForReport(ctx context.Context, roundID string) (RoundReport, error) {
	for {
		result, err := app.Client.WaitForFlow(ctx, "budget-round-"+roundID, dex.WaitForFlowOptions{NeedsResults: true})
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			continue
		}
		if err != nil {
			return RoundReport{}, err
		}
		if result.Status != dex.FlowCompleted {
			return RoundReport{}, fmt.Errorf("round ended with status %v: %s", result.Status, result.ErrorMessage)
		}
		var report RoundReport
		if err := result.DecodeSingleOutput(&report); err != nil {
			return RoundReport{}, err
		}
		return report, nil
	}
}
