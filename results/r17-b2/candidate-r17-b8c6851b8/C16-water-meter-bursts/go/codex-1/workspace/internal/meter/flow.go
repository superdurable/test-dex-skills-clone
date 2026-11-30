package meter

import (
	"crypto/sha256"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Reading struct {
	MeterID      string  `json:"meter_id"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volume_liters"`
}

func (r Reading) Reference() string {
	return fmt.Sprintf("%s:%d", r.MeterID, r.Sequence)
}

func FlowID(meterID string) string {
	return fmt.Sprintf("water-meter-%x", sha256.Sum256([]byte(meterID)))
}

var (
	readings  = dex.DefineChannel[Reading]("readings")
	Completed = dex.DefineAttribute[int64]("completed")
)

type MeterReadingsFlow struct {
	dex.FlowDefaults
	services *Services
	receipts *Receipts
}

func NewFlow(services *Services, receipts *Receipts) *MeterReadingsFlow {
	return &MeterReadingsFlow{services: services, receipts: receipts}
}

func (f *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(nextReading{}),
		dex.DefineStep(recordConsumption{services: f.services, receipts: f.receipts}),
		dex.DefineStep(checkForLeaks{services: f.services, receipts: f.receipts}),
		dex.DefineStep(retryConsumption{}),
		dex.DefineStep(retryLeakCheck{}),
	}
}

func (f *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.EnqueueReading, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Channels:   []dex.ChannelDef{readings},
		Attributes: []dex.AttributeDef{Completed},
	}
}

func (*MeterReadingsFlow) EnqueueReading(ctx dex.Context, input Reading) (*dex.RPCResult[dex.None], error) {
	if input.MeterID == "" || FlowID(input.MeterID) != ctx.FlowID() {
		return nil, fmt.Errorf("reading does not belong to this meter")
	}
	if err := readings.Publish(ctx, input); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:field attribute-key:completed value-type:int64 editable:false description:"Completed readings in this run"
func (*MeterReadingsFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	completed, err := Completed.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"completed": completed}}, nil
}

// dex:field attribute-key:completed value-type:int64 editable:false description:"Completed readings in this run"
func (*MeterReadingsFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	completed, err := Completed.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"completed": completed}}, nil
}

// dex:group group-id:reading group-label:"Handle reading"
// dex:explanation text:"Select the initial reading or take the oldest queued reading."
type nextReading struct {
	dex.StepDefaults
}

func (nextReading) WaitFor(_ dex.Context, input Reading) (*dex.Wait, error) {
	if input.MeterID != "" {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(readings.ForOne()), nil
}

func (nextReading) Execute(ctx dex.Context, input Reading) (*dex.StepDecision, error) {
	if input.MeterID == "" {
		queued, err := readings.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(queued) != 1 {
			return nil, fmt.Errorf("expected one queued reading, got %d", len(queued))
		}
		input = queued[0]
	}
	return dex.GoTo(recordConsumption{}, input), nil
}

// dex:group group-id:reading group-label:"Handle reading"
// dex:explanation text:"Add a new reading to the household consumption record."
type recordConsumption struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
	receipts *Receipts
}

func (recordConsumption) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryConsumption{}, nil),
	}
}

func (s recordConsumption) Execute(ctx dex.Context, r Reading) (*dex.StepDecision, error) {
	done, err := s.receipts.Contains(ctx, r)
	if err != nil {
		return nil, err
	}
	if done {
		completed, err := Completed.Get(ctx)
		if err != nil {
			return nil, err
		}
		return dex.ForceCompleteIfChannelsEmpty(completed, []dex.ChannelDef{readings},
			dex.MovementOf(nextReading{}, Reading{})), nil
	}
	if err := s.services.recordConsumption(ctx, r); err != nil {
		return nil, err
	}
	return dex.GoTo(checkForLeaks{}, r), nil
}

// dex:group group-id:reading group-label:"Handle reading"
// dex:explanation text:"Check the reading for leaks, commit progress, and close if the queue has drained."
type checkForLeaks struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
	receipts *Receipts
}

func (checkForLeaks) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryLeakCheck{}, nil),
	}
}

func (s checkForLeaks) Execute(ctx dex.Context, r Reading) (*dex.StepDecision, error) {
	completed, err := Completed.Get(ctx)
	if err != nil {
		return nil, err
	}
	done, err := s.receipts.Contains(ctx, r)
	if err != nil {
		return nil, err
	}
	if !done {
		if err := s.services.checkForLeaks(ctx, r); err != nil {
			return nil, err
		}
		if err := s.receipts.Save(ctx, r); err != nil {
			return nil, err
		}
	}
	// A retry that finds its saved receipt still owes this Dex progress commit.
	if err := Completed.Set(ctx, completed+1); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(completed+1, []dex.ChannelDef{readings},
		dex.MovementOf(nextReading{}, Reading{})), nil
}

// dex:group group-id:reading group-label:"Handle reading"
// dex:explanation text:"Wait before resuming consumption recording after its retry budget is exhausted."
type retryConsumption struct {
	dex.StepDefaults
}

func (retryConsumption) WaitFor(dex.Context, Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (retryConsumption) Execute(_ dex.Context, r Reading) (*dex.StepDecision, error) {
	return dex.GoTo(recordConsumption{}, r), nil
}

// dex:group group-id:reading group-label:"Handle reading"
// dex:explanation text:"Wait before resuming leak detection after its retry budget is exhausted."
type retryLeakCheck struct {
	dex.StepDefaults
}

func (retryLeakCheck) WaitFor(dex.Context, Reading) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (retryLeakCheck) Execute(_ dex.Context, r Reading) (*dex.StepDecision, error) {
	return dex.GoTo(checkForLeaks{}, r), nil
}
