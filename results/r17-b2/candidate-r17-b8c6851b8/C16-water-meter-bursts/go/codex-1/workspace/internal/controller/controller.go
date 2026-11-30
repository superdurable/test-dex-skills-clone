package controller

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"

	"smartwater/internal/meter"
)

type Controller struct {
	client   *dex.Client
	flow     *meter.MeterReadingsFlow
	receipts *meter.Receipts
	initial  dex.InitialAttributeDef

	mu    sync.Mutex
	tails map[string]chan struct{}
}

func New(client *dex.Client, flow *meter.MeterReadingsFlow, receipts *meter.Receipts) (*Controller, error) {
	initial, err := dex.InitialAttribute(meter.Completed, int64(0))
	if err != nil {
		return nil, err
	}
	return &Controller{client: client, flow: flow, receipts: receipts, initial: initial,
		tails: make(map[string]chan struct{})}, nil
}

func (c *Controller) Submit(ctx context.Context, r meter.Reading) error {
	// Order overlapping submissions at the admission boundary. Only Dex holds work
	// after acknowledgment, and the tail is removed when the last caller leaves.
	c.mu.Lock()
	previous := c.tails[r.MeterID]
	current := make(chan struct{})
	c.tails[r.MeterID] = current
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		close(current)
		if c.tails[r.MeterID] == current {
			delete(c.tails, r.MeterID)
		}
	}()

	if previous != nil {
		<-previous
	}
	// Finish admission when the gateway disconnects before it receives a reply.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 20*time.Second)
	defer cancel()

	if done, err := c.receipts.Contains(ctx, r); err != nil || done {
		return err
	}

	flowID := meter.FlowID(r.MeterID)
	startID := "start:" + r.Reference()
	enqueueID := "enqueue:" + r.Reference()
	start := dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      &startID,
		Attributes:     []dex.InitialAttributeDef{c.initial},
	}

	for delay := 10 * time.Millisecond; ; delay = min(2*delay, time.Second) {
		_, err := c.client.StartFlow(ctx, c.flow, flowID, r, start)
		var alreadyStarted *dex.FlowAlreadyStartedError
		if errors.As(err, &alreadyStarted) {
			err = c.client.InvokeRPCWithOptions(ctx, flowID, c.flow.EnqueueReading, r, nil,
				dex.RPCInvokeOptions{RequestID: &enqueueID})
		}
		if err == nil || !retryAdmission(err) {
			return err
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return errors.Join(ctx.Err(), err)
		case <-timer.C:
		}
	}
}

func retryAdmission(err error) bool {
	var inactive *dex.FlowNotActiveOrNotFoundError
	var missing *dex.FlowNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &inactive) || errors.As(err, &missing) || errors.As(err, &closing) {
		return true
	}
	var service *dex.ServiceError
	if errors.As(err, &service) {
		switch service.Code {
		case codes.Unavailable, codes.DeadlineExceeded, codes.ResourceExhausted:
			return true
		}
	}
	return false
}

type Progress struct {
	MeterID   string `json:"meter_id"`
	RunID     string `json:"run_id"`
	Status    string `json:"status"`
	Completed int64  `json:"completed"`
}

func (c *Controller) Progress(ctx context.Context, meterID string) (Progress, error) {
	flowID := meter.FlowID(meterID)
	info, err := c.client.DescribeFlow(ctx, flowID)
	if err != nil {
		return Progress{}, err
	}
	progress := Progress{MeterID: meterID, RunID: info.RunID, Status: info.Status.String()}
	_, err = c.client.GetFlowRunAttributes(ctx, flowID, info.RunID,
		dex.ReadAttribute(meter.Completed, &progress.Completed))
	return progress, err
}
