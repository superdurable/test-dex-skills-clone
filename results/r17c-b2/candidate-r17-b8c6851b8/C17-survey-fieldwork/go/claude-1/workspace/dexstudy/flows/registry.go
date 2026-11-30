package flows

import (
	"context"
	"errors"
	"time"

	"dexstudy/panel"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// App is the worker and client for the study and fieldwork Flows.
type App struct {
	Client       *dex.Client
	Study        *StudyFlow
	Fieldwork    *FieldworkFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

func Start(dexAddr, cacheDir string, p *panel.Client) (*App, error) {
	app := &App{workerResult: make(chan error, 1)}
	provider := func() *dex.Client { return app.Client }
	app.Fieldwork = &FieldworkFlow{panel: p, client: provider}
	app.Study = &StudyFlow{client: provider, fw: app.Fieldwork}
	app.Fieldwork.study = app.Study

	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	app.cache = cache
	registry, err := dex.NewRegistry([]dex.Flow{app.Study, app.Fieldwork})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.Client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddr})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, app.Client.Close(), cache.Close())
	}
	go func() { app.workerResult <- app.worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

func (a *App) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.Client.Close(), a.cache.Close())
}
