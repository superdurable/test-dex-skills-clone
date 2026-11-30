package meter

import (
	"crypto/sha256"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Reading struct {
	MeterID      string  `json:"meter_id"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volume_liters"`
}

func (reading Reading) Validate() error {
	if strings.TrimSpace(reading.MeterID) == "" {
		return fmt.Errorf("meter_id must be nonempty")
	}
	if reading.VolumeLiters < 0 || math.IsNaN(reading.VolumeLiters) || math.IsInf(reading.VolumeLiters, 0) {
		return fmt.Errorf("volume_liters must be a finite nonnegative number")
	}
	return nil
}

func (reading Reading) Reference() string {
	return reading.MeterID + ":" + strconv.FormatInt(reading.Sequence, 10)
}

func FlowID(meterID string) string {
	return fmt.Sprintf("water-meter-%x", sha256.Sum256([]byte(meterID)))
}

type Progress struct {
	Completed    int64  `json:"completed"`
	LastSequence *int64 `json:"last_completed_sequence,omitempty"`
}

var (
	readings      = dex.DefineChannel[Reading]("readings")
	FirstSequence = dex.DefineAttribute[int64]("first-sequence")
	RunProgress   = dex.DefineAttribute[Progress]("progress")
)

type MeterReadingsFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *MeterReadingsFlow {
	return &MeterReadingsFlow{services: services}
}

func (flow *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(takeReading{}),
		dex.DefineStep(recordConsumption{services: flow.services}),
		dex.DefineStep(checkForLeaks{services: flow.services}),
		dex.DefineStep(retryConsumption{}),
		dex.DefineStep(retryLeakCheck{}),
	}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{FirstSequence, RunProgress},
		Channels:   []dex.ChannelDef{readings},
	}
}

func (flow *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	// Transactional RPCs also replay a recorded acknowledgment after the run closes.
	return []dex.RPCDef{
		dex.DefineRPC(flow.EnqueueReading, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*MeterReadingsFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*MeterReadingsFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*MeterReadingsFlow) EnqueueReading(ctx dex.Context, reading Reading) (*dex.RPCResult[string], error) {
	if err := reading.Validate(); err != nil {
		return nil, err
	}
	if FlowID(reading.MeterID) != ctx.FlowID() {
		return nil, fmt.Errorf("reading belongs to a different meter")
	}
	first, err := FirstSequence.Get(ctx)
	if err != nil {
		return nil, err
	}
	if reading.Sequence != first {
		if err := readings.Publish(ctx, reading); err != nil {
			return nil, err
		}
	}
	return &dex.RPCResult[string]{Output: ctx.RunID()}, nil
}

// dex:group group-id:reading group-label:"Process reading"
// dex:explanation text:"Take the starting reading or the oldest queued reading."
type takeReading struct {
	dex.StepDefaults
}

func (takeReading) WaitFor(_ dex.Context, first Reading) (*dex.Wait, error) {
	if first.MeterID != "" {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(readings.ForOne()), nil
}

func (takeReading) Execute(ctx dex.Context, first Reading) (*dex.StepDecision, error) {
	if first.MeterID != "" {
		return dex.GoTo(recordConsumption{}, first), nil
	}
	queued, err := readings.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(queued) != 1 {
		return nil, fmt.Errorf("expected one queued reading, got %d", len(queued))
	}
	return dex.GoTo(recordConsumption{}, queued[0]), nil
}

// dex:group group-id:reading group-label:"Process reading"
// dex:explanation text:"Add the reading to consumption using its stable meter and sequence reference."
type recordConsumption struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (recordConsumption) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryConsumption{}, nil),
	}
}

func (step recordConsumption) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	if err := step.services.recordConsumption(ctx, reading); err != nil {
		return nil, err
	}
	return dex.GoTo(checkForLeaks{}, reading), nil
}

// dex:group group-id:reading group-label:"Process reading"
// dex:explanation text:"Check for leaks, advance progress, and close the run when its queue is empty."
type checkForLeaks struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (checkForLeaks) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryLeakCheck{}, nil),
	}
}

func (step checkForLeaks) Execute(ctx dex.Context, reading Reading) (*dex.StepDecision, error) {
	progress, err := RunProgress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := step.services.checkForLeaks(ctx, reading); err != nil {
		return nil, err
	}
	progress.Completed++
	progress.LastSequence = &reading.Sequence
	if err := RunProgress.Set(ctx, progress); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(
		nil,
		[]dex.ChannelDef{readings},
		dex.MovementOf(takeReading{}, Reading{}),
	), nil
}

// dex:group group-id:recovery group-label:"Retry service calls"
// dex:explanation text:"Keep the reading and retry recording consumption after the retry budget expires."
type retryConsumption struct {
	dex.StepDefaults
}

func (retryConsumption) WaitFor(_ dex.Context, _ Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (retryConsumption) Execute(_ dex.Context, reading Reading) (*dex.StepDecision, error) {
	return dex.GoTo(recordConsumption{}, reading), nil
}

// dex:group group-id:recovery group-label:"Retry service calls"
// dex:explanation text:"Keep the reading and retry the leak check after the retry budget expires."
type retryLeakCheck struct {
	dex.StepDefaults
}

func (retryLeakCheck) WaitFor(_ dex.Context, _ Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (retryLeakCheck) Execute(_ dex.Context, reading Reading) (*dex.StepDecision, error) {
	return dex.GoTo(checkForLeaks{}, reading), nil
}
