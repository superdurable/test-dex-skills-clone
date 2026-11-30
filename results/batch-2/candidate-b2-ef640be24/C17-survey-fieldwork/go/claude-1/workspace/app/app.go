// Package app wires the Flows, the Worker, and the Client.
package app

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"researchstudies/fieldwork"
	"researchstudies/study"
)

type Application struct {
	Client    *dex.Client
	Study     *study.StudyFlow
	Fieldwork *fieldwork.FieldworkFlow

	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

func Start(flowServiceAddress, cacheDir string, panels fieldwork.PanelService) (*Application, error) {
	application := &Application{workerResult: make(chan error, 1)}
	clientProvider := func() *dex.Client { return application.Client }

	application.Fieldwork = fieldwork.NewFieldworkFlow(panels, application.notifyStudy)
	application.Study = study.NewStudyFlow(clientProvider, application.Fieldwork)

	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	application.cache = cache
	registry, err := dex.NewRegistry([]dex.Flow{application.Study, application.Fieldwork})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	application.Client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: flowServiceAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	application.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: flowServiceAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, application.Client.Close(), cache.Close())
	}
	go func() { application.workerResult <- application.worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := application.worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(err, application.Stop(context.Background()))
	}
	return application, nil
}

// notifyStudy tells a study that one of its fieldwork ended. A study that is
// already closed needs no report.
func (application *Application) notifyStudy(ctx context.Context, fieldworkNumber string, link fieldwork.StudyLink, outcome fieldwork.Outcome) error {
	requestID := link.StudyNumber + "/ended/" + fieldworkNumber
	err := application.Client.InvokeRPCWithOptions(ctx, link.StudyNumber, application.Study.ReportFieldworkEnded,
		study.FieldworkEnd{PanelIndex: link.PanelIndex, Outcome: outcome}, nil,
		dex.RPCInvokeOptions{RequestID: &requestID})
	if err != nil && fieldwork.IsClosedStudyError(err) {
		return nil
	}
	return err
}

func (application *Application) Stop(ctx context.Context) error {
	var stopErr, runErr error
	if application.worker != nil {
		stopErr = application.worker.Stop(ctx)
		select {
		case runErr = <-application.workerResult:
		case <-ctx.Done():
			runErr = ctx.Err()
		}
	}
	var clientErr error
	if application.Client != nil {
		clientErr = application.Client.Close()
	}
	return errors.Join(stopErr, runErr, clientErr, application.cache.Close())
}
