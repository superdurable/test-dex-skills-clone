package revision

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Runtime is the Worker and Client of the revision process, sharing one Registry and cache.
type Runtime struct {
	Flow         *RevisionRoundFlow
	Client       *dex.Client
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

// StartApplication starts a pull Worker and a Client against the Dex Server.
// When startWorker is false only the Client is created.
func StartApplication(serverAddress, cacheDir string, flow *RevisionRoundFlow, startWorker bool) (*Runtime, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: serverAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	application := &Runtime{Flow: flow, Client: client, cache: cache, workerResult: make(chan error, 1)}
	if !startWorker {
		return application, nil
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: serverAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	application.worker = worker
	go func() { application.workerResult <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(err, application.Stop(context.Background()))
	}
	return application, nil
}

// Stop drains the Worker, then closes the Client and the cache.
func (application *Runtime) Stop(ctx context.Context) error {
	var stopErr, runErr error
	if application.worker != nil {
		stopErr = application.worker.Stop(ctx)
		select {
		case runErr = <-application.workerResult:
		case <-ctx.Done():
			runErr = ctx.Err()
		}
	}
	return errors.Join(stopErr, runErr, application.Client.Close(), application.cache.Close())
}

// FlowID is the stable Flow ID of a round.
func FlowID(roundID string) string { return "revision-round-" + roundID }

// StartRound starts a round. Retrying the same call is safe: the request ID derives from the round ID.
func (application *Runtime) StartRound(ctx context.Context, input RoundInput) error {
	requestID := "start-" + input.RoundID
	_, err := application.Client.StartFlow(ctx, application.Flow, FlowID(input.RoundID), input, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

// ReadProgress reads the round's state through the read-only progress RPC.
func (application *Runtime) ReadProgress(ctx context.Context, roundID string) (RoundProgress, error) {
	var progress RoundProgress
	err := application.Client.InvokeRPC(ctx, FlowID(roundID), application.Flow.GetRoundProgress, nil, &progress)
	return progress, err
}

// WaitForReport waits for the round to end and returns its result.
func (application *Runtime) WaitForReport(ctx context.Context, roundID string) (RoundResult, error) {
	for {
		result, err := application.Client.WaitForFlow(ctx, FlowID(roundID), dex.WaitForFlowOptions{NeedsResults: true})
		var pollTimeout *dex.LongPollTimeoutError
		if errors.As(err, &pollTimeout) {
			continue
		}
		if err != nil {
			return RoundResult{}, err
		}
		if result.Status != dex.FlowCompleted {
			return RoundResult{}, errors.New("round " + roundID + " ended as " + string(result.Status) + ": " + result.ErrorMessage)
		}
		var round RoundResult
		if err := result.DecodeSingleOutput(&round); err != nil {
			return RoundResult{}, err
		}
		return round, nil
	}
}

// ReadReport reads the stored report of a round, running or closed.
func (application *Runtime) ReadReport(ctx context.Context, roundID string) (string, error) {
	var report string
	_, err := application.Client.GetAttributes(ctx, FlowID(roundID), dex.ReadAttribute(RoundReport, &report))
	return report, err
}
