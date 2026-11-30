package main

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Reading struct {
	MeterID  string  `json:"meterId"`
	Sequence int64   `json:"sequence"`
	Volume   float64 `json:"volume"`
}

var readings = dex.DefineChannel[Reading]("readings")
var completed = dex.DefineAttribute[int64]("completed")

type MeterFlow struct{ dex.FlowDefaults }

func (*MeterFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(processReading{})}
}
func (*MeterFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{completed}, Channels: []dex.ChannelDef{readings}}
}
func (f *MeterFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.SubmitReading, &dex.RPCOptions{IsTransactional: true}), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*MeterFlow) SubmitReading(ctx dex.Context, r Reading) (*dex.RPCResult[dex.None], error) {
	if err := readings.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:field attribute-key:completed value-type:int64 editable:false description:"Readings fully handled in this run"
func (*MeterFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	n, err := completed.Get(ctx)
	var missing *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &missing) {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"completed": n}}, nil
}

// dex:field attribute-key:completed value-type:int64 editable:false description:"Readings fully handled in this run"
func (*MeterFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	n, err := completed.Get(ctx)
	var missing *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &missing) {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"completed": n}}, nil
}

// dex:group group-id:process group-label:"Process readings"
// dex:explanation text:"Record and check one reading before taking the next."
type processReading struct{ dex.StepDefaults }

func (processReading) WaitFor(_ dex.Context, r *Reading) (*dex.Wait, error) {
	if r != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(readings.ForOne()), nil
}
func (processReading) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second}
}
func (processReading) Execute(ctx dex.Context, r *Reading) (*dex.StepDecision, error) {
	if r == nil {
		values, err := readings.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(values) != 1 {
			return nil, fmt.Errorf("expected one reading")
		}
		r = &values[0]
	}
	if err := addConsumption(*r); err != nil {
		return nil, err
	}
	if err := checkLeak(*r); err != nil {
		return nil, err
	}
	n, err := completed.Get(ctx)
	if err != nil {
		var missing *dex.AttributeNotFoundError
		if !errors.As(err, &missing) {
			return nil, err
		}
		n = 0
	}
	if err = completed.Set(ctx, n+1); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(nil, []dex.ChannelDef{readings}, dex.MovementOf(processReading{}, (*Reading)(nil))), nil
}
func addConsumption(Reading) error { return nil }
func checkLeak(Reading) error      { return nil }
