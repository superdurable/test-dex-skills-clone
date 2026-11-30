// Package app wires the Dex registry, Worker and Client of the survey fieldwork application.
package app

import (
	"context"
	"errors"
	"time"

	"fieldwork/internal/fieldwork"
	"fieldwork/internal/panel"
	"fieldwork/internal/study"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Config struct {
	DexAddress        string
	PanelServiceURL   string
	CacheDir          string
	FieldworkPoll     time.Duration
	StudyPoll         time.Duration
	MaxConcurrentTask int
}

type Application struct {
	Cache        *blobcache.Cache
	Worker       *dex.Worker
	Client       *dex.Client
	Fieldwork    *fieldwork.FieldworkFlow
	Study        *study.StudyFlow
	workerResult chan error
}

func Start(cfg Config) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cfg.CacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	app := &Application{Cache: cache, workerResult: make(chan error, 1)}
	panels := panel.New(cfg.PanelServiceURL)
	app.Fieldwork = fieldwork.NewFlow(panels, cfg.FieldworkPoll)
	app.Study = study.NewFlow(func() *dex.Client { return app.Client }, app.Fieldwork, cfg.StudyPoll)
	registry, err := dex.NewRegistry([]dex.Flow{app.Fieldwork, app.Study})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.Client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: cfg.DexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	slots := cfg.MaxConcurrentTask
	if slots == 0 {
		slots = 64
	}
	app.Worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: cfg.DexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: slots},
	})
	if err != nil {
		return nil, errors.Join(err, app.Client.Close(), cache.Close())
	}
	go func() { app.workerResult <- app.Worker.Start() }()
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
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.Client.Close(), a.Cache.Close())
}
