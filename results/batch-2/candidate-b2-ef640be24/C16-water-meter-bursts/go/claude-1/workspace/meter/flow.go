// Package meter holds the durable process that handles the readings of ONE smart water meter.
//
// One MeterReadingsFlow run exists per meter only while that meter has received readings that
// are not yet handled. The Flow ID is derived from the meter ID. When the last received reading is
// handled the run closes atomically with the "queue is empty" check, so a quiet meter leaves
// nothing running. The next reading starts a new run.
package meter

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Reading is one message from the meter gateway.
type Reading struct {
	MeterID  string  `json:"meterId"`
	Sequence int64   `json:"sequence"`
	Volume   float64 `json:"volume"`
}

// Reference identifies a reading to downstream services, which ignore repeats of it.
func (reading Reading) Reference() string {
	return reading.MeterID + "/" + formatSequence(reading.Sequence)
}

// ConsumptionService adds a reading to the household's consumption record.
// It ignores a repeated reference.
type ConsumptionService interface {
	AddReading(ctx context.Context, reference string, meterID string, volume float64) error
}

// LeakDetectionService checks a reading for leaks. The reference makes repeats harmless.
type LeakDetectionService interface {
	CheckReading(ctx context.Context, reference string, meterID string, volume float64) error
}

// MeterProgress is what operators read while a meter's readings are being handled.
type MeterProgress struct {
	// Done is the number of readings fully handled (consumption added and leak check done) by this run.
	Done int64 `json:"done"`
	// Waiting is the number of accepted readings that are queued and not yet picked up.
	Waiting int `json:"waiting"`
	// LastSequence is the sequence number of the most recent reading that was fully handled.
	LastSequence int64 `json:"lastSequence"`
}

var (
	// Readings queues accepted readings in arrival order. Only awaitReading consumes it.
	Readings = dex.DefineChannel[Reading]("meter-readings")
	// ReadingsDone counts readings fully handled by this run. Only checkLeak writes it.
	//
	// dex:indexed-attribute attribute-key:readings-done index-key:int1 index-type:int value-type:int64 description:"Readings handled"
	ReadingsDone = dex.DefineAttribute[int64]("readings-done",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexInt, IndexKey: "int1"}))
	// LastHandledSequence records the last fully handled reading. Only checkLeak writes it.
	LastHandledSequence = dex.DefineAttribute[int64]("last-handled-sequence")
)

// NextReading is the input of awaitReading. A start carries the first reading; every later round
// carries none and waits for the queue.
type NextReading struct {
	First *Reading `json:"first,omitempty"`
}

// MeterReadingsFlow handles the readings of one meter strictly one after the other.
type MeterReadingsFlow struct {
	dex.FlowDefaults
	consumption ConsumptionService
	leaks       LeakDetectionService
}

// NewMeterReadingsFlow injects the two downstream services.
func NewMeterReadingsFlow(consumption ConsumptionService, leaks LeakDetectionService) *MeterReadingsFlow {
	return &MeterReadingsFlow{consumption: consumption, leaks: leaks}
}

// FlowID is the stable Flow ID of a meter.
func FlowID(meterID string) string { return "meter-" + meterID }

func (flow *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(awaitReading{}),
		dex.DefineStep(addConsumption{consumption: flow.consumption}),
		dex.DefineStep(checkLeak{leaks: flow.leaks}),
	}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ReadingsDone, LastHandledSequence},
		Channels:   []dex.ChannelDef{Readings},
	}
}

func (flow *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.PublishReading, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.GetMeterProgress, &dex.RPCOptions{
			LoadChannels: []dex.ChannelDef{Readings},
		}),
	}
}

// PublishReading queues a reading on a running Flow. It fails with a not-active error when the
// run has closed; the caller then starts a new run with the reading as start input.
func (*MeterReadingsFlow) PublishReading(ctx dex.Context, reading Reading) (*dex.RPCResult[dex.None], error) {
	if err := Readings.Publish(ctx, reading); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// GetMeterProgress reads how many readings are done and how many wait.
func (*MeterReadingsFlow) GetMeterProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[MeterProgress], error) {
	done, err := readInt(ReadingsDone.Get(ctx))
	if err != nil {
		return nil, err
	}
	last, err := readInt(LastHandledSequence.Get(ctx))
	if err != nil {
		return nil, err
	}
	pending, err := Readings.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[MeterProgress]{Output: MeterProgress{Done: done, Waiting: len(pending), LastSequence: last}}, nil
}

// GetDexSummary has no extra fields: the run list already shows the indexed readings-done count.
func (*MeterReadingsFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows the progress of the meter's readings in Dex Web.
//
// dex:field attribute-key:readings-done value-type:int64 editable:false description:"Readings handled"
// dex:field attribute-key:last-handled-sequence value-type:int64 editable:false description:"Last handled sequence"
func (*MeterReadingsFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	done, err := readInt(ReadingsDone.Get(ctx))
	if err != nil {
		return nil, err
	}
	last, err := readInt(LastHandledSequence.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"readings-done":         done,
		"last-handled-sequence": last,
	}}, nil
}

func readInt(value int64, err error) (int64, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return 0, nil
	}
	return value, err
}

// awaitReading takes the next reading from the queue, or the reading the run started with.
//
// dex:group group-id:handle-reading group-label:"Handle one reading"
// dex:explanation text:"Takes the next received reading of the meter in arrival order."
type awaitReading struct {
	dex.StepDefaults
}

func (awaitReading) WaitFor(_ dex.Context, next NextReading) (*dex.Wait, error) {
	if next.First != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(Readings.ForOne()), nil
}

func (awaitReading) Execute(ctx dex.Context, next NextReading) (*dex.StepDecision, error) {
	if next.First != nil {
		return dex.GoTo(addConsumption{}, *next.First), nil
	}
	messages, err := Readings.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(addConsumption{}, messages[0]), nil
}

func serviceStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    time.Minute,
			TotalDuration:      24 * time.Hour,
		},
	}
}

// addConsumption is the first service call. Its reference makes a retry harmless.
//
// dex:group group-id:handle-reading group-label:"Handle one reading"
// dex:explanation text:"Adds the reading to the household's consumption record."
type addConsumption struct {
	dex.StepDefaultsNoWaitFor[Reading]
	consumption ConsumptionService
}

func (addConsumption) GetStepOptions() *dex.StepOptions { return serviceStepOptions() }

func (step addConsumption) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	if err := step.consumption.AddReading(ctx, reading.Reference(), reading.MeterID, reading.Volume); err != nil {
		return nil, err
	}
	return dex.GoTo(checkLeak{}, reading), nil
}

// checkLeak is the second service call. It then counts the reading as done and either closes the
// run, when no received reading is waiting, or loops to the next one. The emptiness check and the
// close are one atomic decision, so a reading published at that moment is never lost: it either
// stays queued for the next round or its publish fails and the caller starts a new run.
//
// dex:group group-id:handle-reading group-label:"Handle one reading"
// dex:explanation text:"Checks the reading for leaks, counts it as done, then continues with the next reading or closes the run."
type checkLeak struct {
	dex.StepDefaultsNoWaitFor[Reading]
	leaks LeakDetectionService
}

func (checkLeak) GetStepOptions() *dex.StepOptions { return serviceStepOptions() }

func (step checkLeak) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	if err := step.leaks.CheckReading(ctx, reading.Reference(), reading.MeterID, reading.Volume); err != nil {
		return nil, err
	}
	done, err := readInt(ReadingsDone.Get(ctx))
	if err != nil {
		return nil, err
	}
	done++
	if err := ReadingsDone.Set(ctx, done); err != nil {
		return nil, err
	}
	if err := LastHandledSequence.Set(ctx, reading.Sequence); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(done, []dex.ChannelDef{Readings},
		dex.MovementOf(awaitReading{}, NextReading{})), nil
}
