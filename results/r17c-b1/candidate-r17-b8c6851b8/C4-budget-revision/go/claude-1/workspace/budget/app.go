package budget

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Application struct {
	Flow         *BudgetRoundFlow
	Client       *dex.Client
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

func StartApplication(dexAddress, cacheDir, servicesURL string) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := NewBudgetRoundFlow(NewServices(servicesURL))
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &Application{Flow: flow, Client: client, cache: cache, worker: worker, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

func (a *Application) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.Client.Close(), a.cache.Close())
}
