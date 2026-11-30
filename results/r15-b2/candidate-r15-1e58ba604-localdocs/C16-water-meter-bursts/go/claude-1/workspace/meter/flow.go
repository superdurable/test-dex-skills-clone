// Package meter handles smart-meter readings with Dex.
//
// One short-lived MeterReadingsFlow per meter (Flow ID "meter-<id>"). Readings
// queue in a Channel and one Step handles them in arrival order. When the queue
// is empty the Flow completes atomically, so a quiet meter has nothing running.
package meter

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Reading struct {
	MeterID      string  `json:"meterId"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volumeLiters"`
}

type Progress struct {
	Done          int64 `json:"done"`
	Pending       int64 `json:"pending"`
	LastSequence  int64 `json:"lastSequence"`
	LeaksSuspects int64 `json:"leaksSuspected"`
}

var (
	Readings      = dex.DefineChannel[Reading]("readings")
	DoneCount     = dex.DefineAttribute[int64]("done-count")
	LastSequence  = dex.DefineAttribute[int64]("last-sequence")
	LeakSuspected = dex.DefineAttribute[int64]("leak-suspected-count")
)

type MeterReadingsFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewMeterReadingsFlow(s *Services) *MeterReadingsFlow { return &MeterReadingsFlow{services: s} }

func FlowID(meterID string) string { return "meter-" + meterID }

func (f *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(handleReading{services: f.services})}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{DoneCount, LastSequence, LeakSuspected},
		Channels:   []dex.ChannelDef{Readings},
	}
}

func (f *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.SubmitReading, nil),
		dex.DefineRPC(f.GetProgress, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{Readings}}),
	}
}

// SubmitReading only publishes; the handling Step owns all state.
func (*MeterReadingsFlow) SubmitReading(ctx dex.Context, r Reading) (*dex.RPCResult[dex.None], error) {
	if err := Readings.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func getInt(ctx dex.Context, a dex.Attribute[int64]) (int64, error) {
	v, err := a.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return 0, nil
	}
	return v, err
}

func (*MeterReadingsFlow) GetProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[Progress], error) {
	var p Progress
	var err error
	if p.Done, err = getInt(ctx, DoneCount); err != nil {
		return nil, err
	}
	if p.LastSequence, err = getInt(ctx, LastSequence); err != nil {
		return nil, err
	}
	if p.LeaksSuspects, err = getInt(ctx, LeakSuspected); err != nil {
		return nil, err
	}
	msgs, err := Readings.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	p.Pending = int64(len(msgs))
	return &dex.RPCResult[Progress]{Output: p}, nil
}

// StepInput carries the first reading of a run; empty means "take the next from the queue".
type StepInput struct {
	First *Reading `json:"first,omitempty"`
}

// handleReading: add to consumption record, then leak check, one reading at a time.
// Directive comments are for Dex Web graph metadata.
//
// dex:group group-id:readings group-label:"Readings"
// dex:explanation text:"Adds one meter reading to the consumption record, checks it for leaks, then continues with the next queued reading or completes."
type handleReading struct {
	dex.StepDefaults
	services *Services
}

func (handleReading) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 2 * time.Minute}
}

func (handleReading) WaitFor(_ dex.Context, in StepInput) (*dex.Wait, error) {
	if in.First != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(Readings.ForOne()), nil
}

func (s handleReading) Execute(ctx dex.Context, in StepInput) (*dex.StepDecision, error) {
	var r Reading
	if in.First != nil {
		r = *in.First
	} else {
		got, err := Readings.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(got) != 1 {
			return nil, errors.New("expected one reading")
		}
		r = got[0]
	}
	last, err := getInt(ctx, LastSequence)
	if err != nil {
		return nil, err
	}
	if last == r.Sequence {
		// Gateway resend of the reading just handled: nothing to do.
		return dex.ForceCompleteIfChannelsEmpty(nil, []dex.ChannelDef{Readings},
			dex.MovementOf(handleReading{services: s.services}, StepInput{})), nil
	}
	// Both calls are safe to repeat: the consumption service dedupes by reference,
	// and the leak check is a read-only evaluation.
	if err := s.services.AddReading(ctx, r); err != nil {
		return nil, err
	}
	leak, err := s.services.CheckLeak(ctx, r)
	if err != nil {
		return nil, err
	}
	done, err := getInt(ctx, DoneCount)
	if err != nil {
		return nil, err
	}
	if err := DoneCount.Set(ctx, done+1); err != nil {
		return nil, err
	}
	if err := LastSequence.Set(ctx, r.Sequence); err != nil {
		return nil, err
	}
	if leak {
		n, err := getInt(ctx, LeakSuspected)
		if err != nil {
			return nil, err
		}
		if err := LeakSuspected.Set(ctx, n+1); err != nil {
			return nil, err
		}
	}
	return dex.ForceCompleteIfChannelsEmpty(done+1, []dex.ChannelDef{Readings},
		dex.MovementOf(handleReading{services: s.services}, StepInput{})), nil
}
