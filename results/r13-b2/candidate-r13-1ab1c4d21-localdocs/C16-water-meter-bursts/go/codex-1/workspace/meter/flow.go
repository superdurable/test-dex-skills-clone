package meter

import (
	"fmt"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Reading struct {
	MeterID      string  `json:"meter_id"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volume_liters"`
}

var (
	readings = dex.DefineChannel[Reading]("readings")
	progress = dex.DefineAttribute[readingProgress]("reading-progress")
)

type readingProgress struct {
	Done int            `json:"done"`
	Seen map[int64]bool `json:"seen"`
}

type Progress struct {
	RunID string `json:"run_id"`
	Done  int    `json:"done"`
}

type MeterReadings struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *MeterReadings {
	return &MeterReadings{services: services}
}

func (*MeterReadings) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{progress},
		Channels:   []dex.ChannelDef{readings},
	}
}

func (f *MeterReadings) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(TakeReading{}),
		dex.DefineStep(RecordConsumption{services: f.services}),
		dex.DefineStep(CheckForLeak{services: f.services}),
		dex.DefineStep(RetryConsumption{}),
		dex.DefineStep(RetryLeakCheck{}),
	}
}

func (f *MeterReadings) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.EnqueueReading, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetProgress, nil),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*MeterReadings) EnqueueReading(ctx dex.Context, reading Reading) (*dex.RPCResult[dex.None], error) {
	if err := readings.Publish(ctx, reading); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*MeterReadings) GetProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[Progress], error) {
	state, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[Progress]{Output: Progress{RunID: ctx.RunID(), Done: state.Done}}, nil
}

func (*MeterReadings) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*MeterReadings) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func initialProgress() (dex.InitialAttributeDef, error) {
	return dex.InitialAttribute(progress, readingProgress{})
}

// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Take the first reading or the oldest queued reading and skip completed sequences."
type TakeReading struct{ dex.StepDefaults }

func (TakeReading) WaitFor(_ dex.Context, first *Reading) (*dex.Wait, error) {
	if first != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(readings.ForOne()), nil
}

func (TakeReading) Execute(ctx dex.Context, first *Reading) (*dex.StepDecision, error) {
	reading := first
	if reading == nil {
		queued, err := readings.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(queued) != 1 {
			return nil, fmt.Errorf("expected one queued reading, got %d", len(queued))
		}
		reading = &queued[0]
	}
	state, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Seen[reading.Sequence] {
		return dex.ForceCompleteIfChannelsEmpty(state.Done, []dex.ChannelDef{readings},
			dex.MovementOf(TakeReading{}, (*Reading)(nil))), nil
	}
	return dex.GoTo(RecordConsumption{}, *reading), nil
}

// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Add the reading to the household consumption record using its stable reference."
type RecordConsumption struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (RecordConsumption) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RetryConsumption{}, nil),
	}
}

func (s RecordConsumption) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	reference := reading.MeterID + ":" + strconv.FormatInt(reading.Sequence, 10)
	if err := s.services.recordConsumption(ctx, reading, reference); err != nil {
		return nil, err
	}
	return dex.GoTo(CheckForLeak{}, reading), nil
}

// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Check for a leak, commit the completed count, and finish when the queue is empty."
type CheckForLeak struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (CheckForLeak) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RetryLeakCheck{}, nil),
	}
}

func (s CheckForLeak) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	state, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := s.services.checkForLeak(ctx, reading); err != nil {
		return nil, err
	}
	if state.Seen == nil {
		state.Seen = make(map[int64]bool)
	}
	state.Seen[reading.Sequence] = true
	state.Done++
	if err := progress.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(state.Done, []dex.ChannelDef{readings},
		dex.MovementOf(TakeReading{}, (*Reading)(nil))), nil
}

// dex:group group-id:retry-consumption group-label:"Retry consumption"
// dex:explanation text:"Wait before reopening the consumption retry window for the same reading."
type RetryConsumption struct{ dex.StepDefaults }

func (RetryConsumption) WaitFor(dex.Context, Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (RetryConsumption) Execute(_ dex.Context, reading Reading) (*dex.StepDecision, error) {
	return dex.GoTo(RecordConsumption{}, reading), nil
}

// dex:group group-id:retry-leak group-label:"Retry leak check"
// dex:explanation text:"Wait before reopening the leak-check retry window for the same reading."
type RetryLeakCheck struct{ dex.StepDefaults }

func (RetryLeakCheck) WaitFor(dex.Context, Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (RetryLeakCheck) Execute(_ dex.Context, reading Reading) (*dex.StepDecision, error) {
	return dex.GoTo(CheckForLeak{}, reading), nil
}
