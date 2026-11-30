// Package meter holds the per-meter reading Flow.
package meter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Reading is one smart-meter reading as delivered by the gateway.
type Reading struct {
	MeterID      string  `json:"meterId"`
	Sequence     int64   `json:"sequence"`
	VolumeLiters float64 `json:"volumeLiters"`
}

// Services calls the provided consumption and leak-detection services.
type Services interface {
	AddConsumption(ctx context.Context, r Reading) error
	CheckLeak(ctx context.Context, r Reading) (bool, error)
}

var (
	// Readings of one meter wait here in arrival order.
	ReadingsChannel = dex.DefineChannel[Reading]("readings")
	// ReadingsDone counts readings fully handled in this run (progress for operators).
	ReadingsDone = dex.DefineAttribute[int64]("readings-done")
	// LastSequence is the sequence number of the last handled reading.
	LastSequence = dex.DefineAttribute[int64]("last-sequence")
	// LeaksSuspected counts handled readings flagged by leak detection.
	LeaksSuspected = dex.DefineAttribute[int64]("leaks-suspected")
)

// FlowID is the Flow ID for a meter: one Flow per meter, ever running only while it has readings.
func FlowID(meterID string) string { return "meter-" + meterID }

// MeterReadingsFlow handles the readings of one meter, one at a time, in arrival order.
type MeterReadingsFlow struct {
	dex.FlowDefaults
	services Services
}

func NewMeterReadingsFlow(s Services) *MeterReadingsFlow { return &MeterReadingsFlow{services: s} }

func (f *MeterReadingsFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(handleReading{services: f.services})}
}

func (f *MeterReadingsFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.AcceptReading, nil)}
}

func (*MeterReadingsFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ReadingsDone, LastSequence, LeaksSuspected},
		Channels:   []dex.ChannelDef{ReadingsChannel},
	}
}

// AcceptReading only publishes; the handling Step owns all state, so concurrent calls never conflict.
func (*MeterReadingsFlow) AcceptReading(ctx dex.Context, r Reading) (*dex.RPCResult[dex.None], error) {
	if err := ReadingsChannel.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:group Readings
// dex:explanation text:"Adds one reading to the household consumption record, checks it for a leak, then takes the next queued reading or ends the run."
type handleReading struct {
	dex.StepDefaults
	services Services
}

// WaitFor: the start reading arrives as input; a looping run (empty input) waits for the next queued one.
func (handleReading) WaitFor(_ dex.Context, r Reading) (*dex.Wait, error) {
	if r.MeterID == "" {
		return dex.Until(ReadingsChannel.ForOne()), nil
	}
	return dex.SkipWaitImmediately(), nil
}

func (s handleReading) Execute(ctx dex.Context, r Reading) (*dex.StepDecision, error) {
	if r.MeterID == "" {
		got, err := ReadingsChannel.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(got) == 0 {
			return nil, errors.New("no reading consumed")
		}
		r = got[0]
	}
	// Consumption ignores repeats by reference, so a retried Step is safe.
	if err := s.services.AddConsumption(ctx, r); err != nil {
		return nil, err
	}
	leak, err := s.services.CheckLeak(ctx, r)
	if err != nil {
		return nil, err
	}
	done, err := counter(ctx, ReadingsDone)
	if err != nil {
		return nil, err
	}
	if err := ReadingsDone.Set(ctx, done+1); err != nil {
		return nil, err
	}
	if err := LastSequence.Set(ctx, r.Sequence); err != nil {
		return nil, err
	}
	if leak {
		n, err := counter(ctx, LeaksSuspected)
		if err != nil {
			return nil, err
		}
		if err := LeaksSuspected.Set(ctx, n+1); err != nil {
			return nil, err
		}
	}
	// Close atomically only when no reading is queued; otherwise continue with the next one.
	return dex.ForceCompleteIfChannelsEmpty(nil, []dex.ChannelDef{ReadingsChannel},
		dex.MovementOf(handleReading{}, Reading{})), nil
}

func counter(ctx dex.Context, a dex.Attribute[int64]) (int64, error) {
	v, err := a.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return 0, nil
	}
	return v, err
}

// HTTPServices calls the provided services over HTTP.
type HTTPServices struct {
	BaseURL string
	HTTP    *http.Client
}

func NewHTTPServices(baseURL string) *HTTPServices {
	return &HTTPServices{BaseURL: baseURL, HTTP: &http.Client{Timeout: 30 * time.Second}}
}

func (h *HTTPServices) post(ctx context.Context, path string, body, out any) error {
	b, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, h.BaseURL+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("POST %s: status %d: %s", path, resp.StatusCode, data)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (h *HTTPServices) AddConsumption(ctx context.Context, r Reading) error {
	return h.post(ctx, "/consumption/readings", map[string]any{
		"reference":     fmt.Sprintf("%s:%d", r.MeterID, r.Sequence),
		"meter_id":      r.MeterID,
		"sequence":      r.Sequence,
		"volume_liters": r.VolumeLiters,
	}, nil)
}

func (h *HTTPServices) CheckLeak(ctx context.Context, r Reading) (bool, error) {
	var out struct {
		LeakSuspected bool `json:"leak_suspected"`
	}
	err := h.post(ctx, "/leak-detection/checks", map[string]any{
		"meter_id": r.MeterID, "sequence": r.Sequence, "volume_liters": r.VolumeLiters,
	}, &out)
	return out.LeakSuspected, err
}

var _ dex.Flow = (*MeterReadingsFlow)(nil)
