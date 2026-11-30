package meter

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller starts the Worker and is the application boundary for the gateway and operators.
type Controller struct {
	flow         *MeterReadingsFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

func NewController(dexAddr, cacheDir, servicesURL string) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewMeterReadingsFlow(NewServices(servicesURL))
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddr})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 256},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	c := &Controller{flow: flow, cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { c.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, c.Stop(context.Background()))
	}
	return c, nil
}

func (c *Controller) Stop(ctx context.Context) error {
	stopErr := c.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-c.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, c.client.Close(), c.cache.Close())
}

// Accept takes one reading from the gateway. Safe to call again for the same reading.
// Returning nil means Dex stored the reading, not that it was handled.
func (c *Controller) Accept(ctx context.Context, r Reading) error {
	if r.MeterID == "" {
		return errors.New("meterId is required")
	}
	id := FlowID(r.MeterID)
	key := fmt.Sprintf("%s:%d", r.MeterID, r.Sequence)
	for attempt := 0; attempt < 5; attempt++ {
		_, err := c.client.StartFlow(ctx, c.flow, id, StepInput{First: &r}, dex.StartFlowOptions{
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
			RequestID:      ptrString("start:" + key),
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		})
		var started *dex.FlowAlreadyStartedError
		if err == nil {
			return nil
		}
		if !errors.As(err, &started) {
			return err
		}
		// A run is active (started by another reading): publish into it.
		err = c.client.InvokeRPCWithOptions(ctx, id, c.flow.SubmitReading, r, nil, dex.RPCInvokeOptions{
			RequestID: ptrString("publish:" + key),
		})
		if err == nil {
			return nil
		}
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		if errors.As(err, &notActive) || errors.As(err, &notFound) {
			continue // the run closed in between; start a new one
		}
		return err
	}
	return errors.New("reading not confirmed; send it again")
}

// Progress reads a meter's counters from Dex without a Worker (works on the latest run).
func (c *Controller) Progress(ctx context.Context, meterID string) (Progress, error) {
	var p Progress
	err := c.client.InvokeRPC(ctx, FlowID(meterID), c.flow.GetProgress, nil, &p)
	if err == nil {
		return p, nil
	}
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		return p, err
	}
	return p, err
}

func ptrString(s string) *string { return &s }
