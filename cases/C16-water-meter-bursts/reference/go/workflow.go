// Package meterreadings runs one short Flow per water meter that handles its readings in arrival order.
package meterreadings

import (
	"errors"
	"fmt"
	"strings"

	"github.com/superdurable/dex/sdk-go/dex"
)

// MeterReading is one reading from the meter gateway.
type MeterReading struct {
	MeterID      string  `json:"meterId"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volumeLiters"`
}

// PendingMeterReading holds the reading that started the run, or nil when the Step waits for the Channel.
type PendingMeterReading struct {
	StartReading *MeterReading `json:"startReading,omitempty"`
}

var (
	// MeterReadings has exactly one consumer, ApplyMeterReading, so readings are handled in publish order.
	MeterReadings = dex.DefineChannel[MeterReading]("meterReadings")
	ReadingsDone  = dex.DefineAttribute[int64]("readings-done")
)

// MeterReadingFlow handles one meter's readings while it has any.
type MeterReadingFlow struct {
	dex.FlowDefaults
	consumption *FakeConsumptionService
	leaks       FakeLeakDetectionService
}

// NewMeterReadingFlow returns the Flow over its consumption and leak services.
func NewMeterReadingFlow(consumption *FakeConsumptionService, leaks FakeLeakDetectionService) *MeterReadingFlow {
	return &MeterReadingFlow{consumption: consumption, leaks: leaks}
}

func (flow *MeterReadingFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(ApplyMeterReading{consumption: flow.consumption, leaks: flow.leaks}),
	}
}

func (flow *MeterReadingFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitMeterReading, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*MeterReadingFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Channels:   []dex.ChannelDef{MeterReadings},
		Attributes: []dex.AttributeDef{ReadingsDone},
	}
}

// SubmitMeterReading validates a reading and queues it; the Step does all the work.
func (*MeterReadingFlow) SubmitMeterReading(ctx dex.Context, reading MeterReading) (*dex.RPCResult[dex.None], error) {
	if strings.TrimSpace(reading.MeterID) == "" || reading.VolumeLiters < 0 {
		return nil, fmt.Errorf("invalid meter reading %+v", reading)
	}
	if err := MeterReadings.Publish(ctx, reading); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// GetDexSummary shows no fields.
func (*MeterReadingFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows how many readings this run has handled.
// dex:field attribute-key:readings-done value-type:int64 editable:false description:"Readings handled"
func (*MeterReadingFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	done, err := readReadingsDone(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"readings-done": done}}, nil
}

// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Add one reading to the consumption record, check it for leaks, and complete once no reading waits."
type ApplyMeterReading struct {
	dex.StepDefaults
	consumption *FakeConsumptionService
	leaks       FakeLeakDetectionService
}

func (ApplyMeterReading) WaitFor(_ dex.Context, input PendingMeterReading) (*dex.Wait, error) {
	if input.StartReading != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(MeterReadings.ForOne()), nil
}

func (step ApplyMeterReading) Execute(ctx dex.Context, input PendingMeterReading) (*dex.StepDecision, error) {
	reading, err := takeMeterReading(ctx, input)
	if err != nil {
		return nil, err
	}
	// The reference makes a resent or retried reading harmless.
	reference := fmt.Sprintf("%s-%d", reading.MeterID, reading.Sequence)
	if err := step.consumption.AddToConsumptionRecord(reading, reference); err != nil {
		return nil, err
	}
	if _, err := step.leaks.CheckForLeak(reading); err != nil {
		return nil, err
	}
	done, err := readReadingsDone(ctx)
	if err != nil {
		return nil, err
	}
	if err := ReadingsDone.Set(ctx, done+1); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(
		nil,
		[]dex.ChannelDef{MeterReadings},
		dex.MovementOf(ApplyMeterReading{}, PendingMeterReading{}),
	), nil
}

// takeMeterReading returns the start reading, or the one reading the wait consumed.
func takeMeterReading(ctx dex.Context, input PendingMeterReading) (MeterReading, error) {
	if input.StartReading != nil {
		return *input.StartReading, nil
	}
	consumed, err := MeterReadings.GetConditionResults(ctx)
	if err != nil {
		return MeterReading{}, err
	}
	if len(consumed) == 0 {
		return MeterReading{}, errors.New("no meter reading was consumed")
	}
	return consumed[0], nil
}

// readReadingsDone returns the handled count; an unset Attribute reads as zero.
func readReadingsDone(ctx dex.Context) (int64, error) {
	done, err := ReadingsDone.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return 0, nil
	}
	return done, err
}

var _ dex.Flow = (*MeterReadingFlow)(nil)
