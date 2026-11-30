package studies

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Application is the Worker and Client for the study and fieldwork Flows.
type Application struct {
	Study     *StudyFlow
	Fieldwork *FieldworkFlow
	cache     *blobcache.Cache
	worker    *dex.Worker
	client    *dex.Client
	workerEnd chan error
}

// StartApplication starts a Worker and a Client against a Dex Server.
func StartApplication(address, cacheDir string, panels PanelService) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	app := &Application{cache: cache, workerEnd: make(chan error, 1)}
	study, fieldwork := NewFlows(panels, func() *dex.Client { return app.client })
	app.Study, app.Fieldwork = study, fieldwork
	registry, err := dex.NewRegistry([]dex.Flow{study, fieldwork})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, app.client.Close(), cache.Close())
	}
	go func() { app.workerEnd <- app.worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// Client returns the Dex Client.
func (app *Application) Client() *dex.Client { return app.client }

// Stop drains the Worker, then closes the Client and cache.
func (app *Application) Stop(ctx context.Context) error {
	stopErr := app.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-app.workerEnd:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, app.client.Close(), app.cache.Close())
}
