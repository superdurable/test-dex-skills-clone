package claims

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Application is the Worker and Client of the expense claim process.
type Application struct {
	Flow         *ExpenseClaimFlow
	Client       *dex.Client
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

// StartApplication starts the Worker and Client against a Dex Server.
func StartApplication(flowServiceAddress, cacheDir string, payroll PayrollService) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewExpenseClaimFlow(payroll)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: flowServiceAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: flowServiceAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &Application{Flow: flow, Client: client, cache: cache, worker: worker, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()

	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// Stop runs after the application stops admitting requests.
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
