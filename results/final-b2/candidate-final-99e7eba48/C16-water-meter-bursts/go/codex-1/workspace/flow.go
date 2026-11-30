package main

import (
	"context"
	"fmt"
	"github.com/superdurable/dex/sdk-go/dex"
	"time"
)

type Reading struct {
	MeterID  string  `json:"meter_id"`
	Sequence int64   `json:"sequence"`
	Volume   float64 `json:"volume"`
}
type Progress struct {
	Done         int64 `json:"done"`
	LastSequence int64 `json:"last_sequence"`
	HasLast      bool  `json:"has_last"`
}

var queue = dex.DefineChannel[Reading]("readings")
var progress = dex.DefineAttribute[Progress]("progress")

type MeterFlow struct{ dex.FlowDefaults }

func (*MeterFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(HandleReading{})}
}
func (*MeterFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{progress}, Channels: []dex.ChannelDef{queue}}
}
func (f *MeterFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.SubmitReading, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*MeterFlow) SubmitReading(ctx dex.Context, r Reading) (*dex.RPCResult[dex.None], error) {
	if err := queue.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:group group-id:processing group-label:"Processing"
// dex:explanation text:"Records a reading and checks it for leaks before taking the next reading."
type HandleReading struct{ dex.StepDefaults }

func (HandleReading) WaitFor(_ dex.Context, r *Reading) (*dex.Wait, error) {
	if r != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(queue.ForOne()), nil
}
func (HandleReading) Execute(ctx dex.Context, r *Reading) (*dex.StepDecision, error) {
	if r == nil {
		values, err := queue.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(values) != 1 {
			return nil, fmt.Errorf("expected one reading")
		}
		r = &values[0]
	}
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := recordConsumption(callCtx, *r); err != nil {
		return nil, err
	}
	if err := checkLeaks(callCtx, *r); err != nil {
		return nil, err
	}
	p, err := progress.Get(ctx)
	if err != nil {
		var missing *dex.AttributeNotFoundError
		if !isMissing(err, &missing) {
			return nil, err
		}
	}
	p.Done++
	p.LastSequence = r.Sequence
	p.HasLast = true
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	return dex.ForceCompleteIfChannelsEmpty(nil, []dex.ChannelDef{queue}, dex.MovementOf(HandleReading{}, (*Reading)(nil))), nil
}
func recordConsumption(context.Context, Reading) error { return nil }
func checkLeaks(context.Context, Reading) error        { return nil }

func (*MeterFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*MeterFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
