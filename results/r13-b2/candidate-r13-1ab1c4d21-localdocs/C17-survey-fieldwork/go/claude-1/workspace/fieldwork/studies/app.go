package studies

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Application is the Worker plus Client for the study and fieldwork Flows.
type Application struct {
	Cache     *blobcache.Cache
	Worker    *dex.Worker
	Client    *dex.Client
	Study     *StudyFlow
	Fieldwork *FieldworkFlow
	result    chan error
}

func StartApplication(dexAddress, cacheDir, panelURL string) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	panel := NewPanelClient(panelURL)
	app := &Application{Cache: cache, result: make(chan error, 1)}
	app.Fieldwork = NewFieldworkFlow(panel)
	app.Study = NewStudyFlow(app.Fieldwork, panel, func() *dex.Client { return app.Client })
	registry, err := dex.NewRegistry([]dex.Flow{app.Fieldwork, app.Study})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.Client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.Worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return nil, errors.Join(err, app.Client.Close(), cache.Close())
	}
	go func() { app.result <- app.Worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.Worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

func (a *Application) Stop(ctx context.Context) error {
	stopErr := a.Worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.result:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.Client.Close(), a.Cache.Close())
}

// Panel returns the panel service client.
func (a *Application) Panel() *PanelClient { return a.Fieldwork.panel }
