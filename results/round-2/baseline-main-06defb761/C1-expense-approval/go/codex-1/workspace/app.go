package expenseclaims

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Application struct {
	Controller Controller
	worker     *dex.Worker
	cache      *blobcache.Cache
	done       chan error
}

func StartApplication(address, cacheDir string) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := &ExpenseClaimFlow{Payroll: FixedPayroll{}}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		cache.Close()
		return nil, err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		cache.Close()
		return nil, err
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: address, Pull: &dex.PullWorkerOptions{MaxConcurrentTasks: 16}})
	if err != nil {
		client.Close()
		cache.Close()
		return nil, err
	}
	app := &Application{Controller: Controller{Client: client, Flow: flow}, worker: worker, cache: cache, done: make(chan error, 1)}
	go func() { app.done <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err = worker.WaitPullRegistered(ctx); err != nil {
		app.Close(context.Background())
		return nil, err
	}
	return app, nil
}
func (a *Application) Close(ctx context.Context) error {
	e := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.done:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(e, runErr, a.Controller.Client.Close(), a.cache.Close())
}
