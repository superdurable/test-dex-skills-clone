// Package meterflow handles the readings of one smart meter.
//
// One Flow ID per meter ("meter-<id>"). A run exists only while the meter has
// unhandled readings: it drains its Channel and then completes atomically
// (ForceCompleteIfChannelsEmpty), so a quiet meter keeps nothing running.
package meterflow

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Reading is one meter reading.
type Reading struct {
	MeterID      string  `json:"meter_id"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volume_liters"`
}

// FlowID is the durable identity of a meter's Flow.
func FlowID(meterID string) string { return "meter-" + meterID }

var (
	ReadingsChannel = dex.DefineChannel[Reading]("readings")
	// HandledSequences lists sequences handled in this run; it drops resent readings.
	HandledSequences = dex.DefineAttribute[[]int64]("handled-sequences")
	DoneCount        = dex.DefineAttribute[int]("done-count")
	LeaksSuspected   = dex.DefineAttribute[int]("leaks-suspected")
	InProgress       = dex.DefineAttribute[int]("in-progress")
)

// Progress is what operators see.
type Progress struct {
	Done           int `json:"done"`
	Queued         int `json:"queued"`
	InProgress     int `json:"in_progress"`
	LeaksSuspected int `json:"leaks_suspected"`
}

// Services calls the provided consumption and leak detection services.
type Services struct {
	BaseURL string
	HTTP    *http.Client
}

func NewServices() (*Services, error) {
	base := strings.TrimRight(os.Getenv("DEX_TEST_SERVICES_URL"), "/")
	if base == "" {
		return nil, fmt.Errorf("DEX_TEST_SERVICES_URL is not set")
	}
	return &Services{BaseURL: base, HTTP: &http.Client{Timeout: 30 * time.Second}}, nil
}

func (s *Services) post(ctx context.Context, path string, body, out any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.BaseURL+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: status %d: %s", path, resp.StatusCode, raw)
	}
	return json.Unmarshal(raw, out)
}

// AddReading is idempotent: the reference is the meter ID and sequence number.
func (s *Services) AddReading(ctx context.Context, r Reading) error {
	var out struct {
		EntryNumber string `json:"entry_number"`
	}
	return s.post(ctx, "/consumption/readings", map[string]any{
		"reference":     fmt.Sprintf("%s:%d", r.MeterID, r.Sequence),
		"meter_id":      r.MeterID,
		"sequence":      r.Sequence,
		"volume_liters": r.VolumeLiters,
	}, &out)
}

func (s *Services) CheckLeak(ctx context.Context, r Reading) (bool, error) {
	var out struct {
		LeakSuspected bool `json:"leak_suspected"`
	}
	err := s.post(ctx, "/leak-detection/checks", map[string]any{
		"meter_id": r.MeterID, "sequence": r.Sequence, "volume_liters": r.VolumeLiters,
	}, &out)
	return out.LeakSuspected, err
}

// MeterFlow is the per-meter Flow.
type MeterFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewMeterFlow(s *Services) *MeterFlow { return &MeterFlow{services: s} }

func (f *MeterFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(nextReading{}),
		dex.DefineStep(addToConsumptionRecord{services: f.services}),
		dex.DefineStep(checkForLeak{services: f.services}),
	}
}

func (f *MeterFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		// Transactional so a repeated request ID still returns its recorded reply
		// after the run closed. It only publishes; the Steps own all state.
		dex.DefineRPC(f.SubmitReading, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetProgress, nil),
	}
}

func (*MeterFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Channels:   []dex.ChannelDef{ReadingsChannel},
		Attributes: []dex.AttributeDef{HandledSequences, DoneCount, LeaksSuspected, InProgress},
	}
}

func (f *MeterFlow) SubmitReading(ctx dex.Context, r Reading) (*dex.RPCResult[dex.None], error) {
	if r.MeterID == "" {
		return nil, fmt.Errorf("meter_id is required")
	}
	if err := ReadingsChannel.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (f *MeterFlow) GetProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[Progress], error) {
	var p Progress
	p.Queued = ReadingsChannel.Size(ctx)
	p.Done = getOr(ctx, DoneCount)
	p.LeaksSuspected = getOr(ctx, LeaksSuspected)
	p.InProgress = getOr(ctx, InProgress)
	return &dex.RPCResult[Progress]{Output: p}, nil
}

func getOr[T any](ctx dex.Context, a dex.Attribute[T]) T {
	v, err := a.Get(ctx)
	if err != nil {
		var zero T
		return zero
	}
	return v
}

// StepInput carries the reading the Step works on. Empty means "take the next queued one".
type StepInput struct {
	Reading *Reading `json:"reading,omitempty"`
}

// dex:group Readings
// dex:explanation text:"Takes the next queued reading of the meter and drops readings already handled."
type nextReading struct{ dex.StepDefaults }

func (nextReading) WaitFor(_ dex.Context, in StepInput) (*dex.Wait, error) {
	if in.Reading != nil {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(ReadingsChannel.ForOne()), nil
}

func (nextReading) Execute(ctx dex.Context, in StepInput) (*dex.StepDecision, error) {
	var r Reading
	if in.Reading != nil {
		r = *in.Reading
	} else {
		msgs, err := ReadingsChannel.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(msgs) == 0 {
			return nil, fmt.Errorf("no reading consumed")
		}
		r = msgs[0]
	}
	handled, err := HandledSequences.Get(ctx)
	if err != nil {
		var nf *dex.AttributeNotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
	}
	if slices.Contains(handled, r.Sequence) {
		// The gateway sent it again.
		return drainOrContinue(), nil
	}
	if err := InProgress.Set(ctx, 1); err != nil {
		return nil, err
	}
	return dex.GoTo(addToConsumptionRecord{}, r), nil
}

func drainOrContinue() *dex.StepDecision {
	return dex.ForceCompleteIfChannelsEmpty(nil, []dex.ChannelDef{ReadingsChannel},
		dex.MovementOf(nextReading{}, StepInput{}))
}

// dex:group Readings
// dex:explanation text:"Adds the reading to the household's consumption record, keyed by meter ID and sequence."
type addToConsumptionRecord struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (s addToConsumptionRecord) Execute(ctx dex.Context, r Reading) (*dex.StepDecision, error) {
	if err := s.services.AddReading(ctx, r); err != nil {
		return nil, err
	}
	return dex.GoTo(checkForLeak{}, r), nil
}

// dex:group Readings
// dex:explanation text:"Checks the reading for a leak, counts it as done, and ends the run when no readings are queued."
type checkForLeak struct {
	dex.StepDefaultsNoWaitFor[Reading]
	services *Services
}

func (s checkForLeak) Execute(ctx dex.Context, r Reading) (*dex.StepDecision, error) {
	leak, err := s.services.CheckLeak(ctx, r)
	if err != nil {
		return nil, err
	}
	handled, err := HandledSequences.Get(ctx)
	if err != nil {
		var nf *dex.AttributeNotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
	}
	if err := HandledSequences.Set(ctx, append(handled, r.Sequence)); err != nil {
		return nil, err
	}
	if err := DoneCount.Set(ctx, getOr(ctx, DoneCount)+1); err != nil {
		return nil, err
	}
	if leak {
		if err := LeaksSuspected.Set(ctx, getOr(ctx, LeaksSuspected)+1); err != nil {
			return nil, err
		}
	}
	if err := InProgress.Set(ctx, 0); err != nil {
		return nil, err
	}
	return drainOrContinue(), nil
}

var _ dex.Flow = (*MeterFlow)(nil)
