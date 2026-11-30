package meterreadings

import (
	"context"
	"errors"
	"fmt"
	"os"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// maximumAcceptAttempts bounds publish-or-start rounds; a start can lose a race with another
// start or with the run completing, and then the reading is published again.
const maximumAcceptAttempts = 3

// MeterReadingController accepts gateway readings and reads a meter's progress.
type MeterReadingController struct {
	client *dex.Client
	flow   *MeterReadingFlow
}

// NewMeterReadingController returns a controller over an existing Client.
func NewMeterReadingController(client *dex.Client, flow *MeterReadingFlow) *MeterReadingController {
	return &MeterReadingController{client: client, flow: flow}
}

// MeterFlowID returns the Flow ID of one meter.
func MeterFlowID(meterID string) string {
	return "meter-" + meterID
}

// AcceptReading publishes the reading to the meter's run, or starts a new run with it.
func (controller *MeterReadingController) AcceptReading(ctx context.Context, reading MeterReading) error {
	flowID := MeterFlowID(reading.MeterID)
	requestID := fmt.Sprintf("meter-reading-%s-%d", reading.MeterID, reading.Sequence)
	for attempt := 0; attempt < maximumAcceptAttempts; attempt++ {
		err := controller.client.InvokeRPC(ctx, flowID, controller.flow.SubmitMeterReading, reading, nil)
		if err == nil {
			return nil
		}
		if !isFlowNotRunning(err) {
			return err
		}
		_, err = controller.client.StartFlow(ctx, controller.flow, flowID,
			PendingMeterReading{StartReading: &reading},
			dex.StartFlowOptions{
				// A quiet meter's run has completed; its next reading starts a new run with the same ID.
				IDReusePolicy: dex.IDReuseAllowIfNotRunning,
				RequestID:     &requestID,
				// A resend of the reading that started the latest run is already accepted.
				AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			})
		if err == nil {
			return nil
		}
		var alreadyStarted *dex.FlowAlreadyStartedError
		if !errors.As(err, &alreadyStarted) {
			return err
		}
	}
	return fmt.Errorf("could not accept reading %d of meter %s", reading.Sequence, reading.MeterID)
}

// ReadReadingsDone reads how many readings the meter's current or latest run has handled.
func (controller *MeterReadingController) ReadReadingsDone(ctx context.Context, meterID string) (int64, error) {
	var done int64
	_, err := controller.client.GetAttributes(ctx, MeterFlowID(meterID), dex.ReadAttribute(ReadingsDone, &done))
	return done, err
}

func isFlowNotRunning(err error) bool {
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	return errors.As(err, &notActive) || errors.As(err, &notFound)
}

// OpenMeterReadingController builds the Flow, its Registry, a blob cache, and a Client.
func OpenMeterReadingController() (*MeterReadingController, func() error, error) {
	flow := NewMeterReadingFlow(NewFakeConsumptionService(), FakeLeakDetectionService{})
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/meter-readings"
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	closeAll := func() error { return errors.Join(client.Close(), cache.Close()) }
	return NewMeterReadingController(client, flow), closeAll, nil
}
