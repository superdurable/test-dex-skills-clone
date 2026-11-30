package meter

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller starts the process (Worker + Client) and exposes the entry
// points the gateway and the operators' actions use.
type Controller struct {
	flow         *MeterReadingsFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

func StartController(address, cacheDir string, consumption ConsumptionService, leaks LeakDetectionService) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := NewMeterReadingsFlow(consumption, leaks)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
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

// Stop runs after the gateway stopped handing over readings.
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

func isNoOpenRun(err error) bool {
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	var closing *dex.FlowClosingError
	return errors.As(err, &notActive) || errors.As(err, &notFound) || errors.As(err, &closing)
}

// SubmitReading accepts one reading from the gateway. It is safe to call again
// with the same reading after a network error.
//
// An open run takes the reading through an RPC. With no open run (quiet meter,
// or the run closed meanwhile) the reading starts a new run. A start that loses
// the race to another start or to an open run goes back to the RPC.
func (c *Controller) SubmitReading(ctx context.Context, reading Reading) error {
	flowID := FlowIDFor(reading.MeterID)
	requestID := "reading-" + reading.Reference()
	for attempt := 0; attempt < 10; attempt++ {
		err := c.client.InvokeRPC(ctx, flowID, c.flow.AcceptReading, reading, nil)
		if err == nil {
			return nil
		}
		if !isNoOpenRun(err) {
			return err
		}
		_, err = c.client.StartFlow(ctx, c.flow, flowID, reading, dex.StartFlowOptions{
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		})
		var alreadyStarted *dex.FlowAlreadyStartedError
		if err == nil {
			return nil
		}
		if !errors.As(err, &alreadyStarted) {
			return err
		}
		// A run is open (or still closing): retry the RPC after a short pause.
		select {
		case <-time.After(50 * time.Millisecond * time.Duration(attempt+1)):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return fmt.Errorf("reading %s not accepted: meter run kept changing state", reading.Reference())
}

// GetProgress reads how many readings of the meter are done. A meter without
// a run reports status "idle".
func (c *Controller) GetProgress(ctx context.Context, meterID string) (MeterProgress, error) {
	var progress MeterProgress
	err := c.client.InvokeRPC(ctx, FlowIDFor(meterID), c.flow.GetMeterProgress, nil, &progress)
	var notFound *dex.FlowNotFoundError
	if isNoOpenRun(err) || errors.As(err, &notFound) {
		return MeterProgress{Status: "idle"}, nil
	}
	return progress, err
}

// ResolveFailedReading is the operator Action: decision is DecisionRetry or DecisionSkip.
func (c *Controller) ResolveFailedReading(ctx context.Context, meterID, decision string) error {
	return c.client.InvokeRPC(ctx, FlowIDFor(meterID), c.flow.ResolveFailedReading,
		FailedReadingDecision{Decision: decision}, nil)
}

// WaitUntilMeterIdle blocks until the meter's run has closed (used by the demo).
func (c *Controller) WaitUntilMeterIdle(ctx context.Context, meterID string) (int64, error) {
	for {
		result, err := c.client.WaitForFlow(ctx, FlowIDFor(meterID), dex.WaitForFlowOptions{NeedsResults: true})
		var poll *dex.LongPollTimeoutError
		if errors.As(err, &poll) {
			continue
		}
		if err != nil {
			return 0, err
		}
		if result.Status != dex.FlowCompleted {
			return 0, fmt.Errorf("meter run ended %s: %s", result.Status, result.ErrorMessage)
		}
		var handled int64
		_ = result.DecodeSingleOutput(&handled)
		return handled, nil
	}
}
