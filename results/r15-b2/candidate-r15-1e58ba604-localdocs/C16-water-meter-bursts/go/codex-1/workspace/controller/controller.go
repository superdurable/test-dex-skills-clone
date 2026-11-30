package controller

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"

	"watermeter/meter"
)

type controller struct {
	client *dex.Client
	flow   *meter.MeterReadingsFlow

	mu    sync.Mutex
	tails map[string]chan struct{}
}

func New(client *dex.Client, flow *meter.MeterReadingsFlow) http.Handler {
	c := &controller{client: client, flow: flow, tails: make(map[string]chan struct{})}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /readings", c.receiveReading)
	mux.HandleFunc("GET /meters/{meter_id}/progress", c.getProgress)
	return mux
}

// enterMeter orders admissions without retaining an entry for a quiet meter.
func (c *controller) enterMeter(flowID string) func() {
	next := make(chan struct{})
	c.mu.Lock()
	previous := c.tails[flowID]
	c.tails[flowID] = next
	c.mu.Unlock()
	if previous != nil {
		<-previous
	}
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.tails[flowID] == next {
			delete(c.tails, flowID)
		}
		close(next)
	}
}

func (c *controller) receiveReading(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MeterID      string   `json:"meter_id"`
		Sequence     *int64   `json:"sequence"`
		VolumeLiters *float64 `json:"volume_liters"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	if err := decoder.Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "expected a JSON reading")
		return
	}
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "expected one JSON reading")
		return
	}
	if body.Sequence == nil || body.VolumeLiters == nil {
		writeError(w, http.StatusBadRequest, "sequence and volume_liters are required")
		return
	}
	reading := meter.Reading{
		MeterID: body.MeterID, Sequence: *body.Sequence, VolumeLiters: *body.VolumeLiters,
	}
	if err := reading.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	flowID := meter.FlowID(reading.MeterID)
	release := c.enterMeter(flowID)
	// Finish admission of a received reading even when the gateway loses its connection.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
	runID, err := c.admit(ctx, flowID, reading)
	cancel()
	release()
	if err != nil {
		log.Printf("admit %s sequence %d: %v", flowID, reading.Sequence, err)
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusServiceUnavailable, "acceptance unconfirmed; retry the same reading")
		return
	}
	writeJSON(w, http.StatusAccepted, struct {
		FlowID string `json:"flow_id"`
		RunID  string `json:"run_id"`
	}{flowID, runID})
}

func (c *controller) admit(ctx context.Context, flowID string, reading meter.Reading) (string, error) {
	startID := "start:" + reading.Reference()
	enqueueID := "enqueue:" + reading.Reference()
	first, err := dex.InitialAttribute(meter.FirstSequence, reading.Sequence)
	if err != nil {
		return "", err
	}
	progress, err := dex.InitialAttribute(meter.RunProgress, meter.Progress{})
	if err != nil {
		return "", err
	}
	start := dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		RequestID:      &startID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		Attributes:     []dex.InitialAttributeDef{first, progress},
	}

	backoff := 25 * time.Millisecond
	for {
		var runID string
		err = c.client.InvokeRPCWithOptions(ctx, flowID, c.flow.EnqueueReading, reading, &runID,
			dex.RPCInvokeOptions{RequestID: &enqueueID})
		if err == nil {
			return runID, nil
		}
		var inactive *dex.FlowNotActiveOrNotFoundError
		var missing *dex.FlowNotFoundError
		if errors.As(err, &inactive) || errors.As(err, &missing) {
			runID, err = c.client.StartFlow(ctx, c.flow, flowID, reading, start)
			if err == nil {
				return runID, nil
			}
		}
		if !retryableAdmission(err) {
			return "", err
		}

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return "", errors.Join(ctx.Err(), err)
		case <-timer.C:
		}
		backoff = min(backoff*2, time.Second)
	}
}

func retryableAdmission(err error) bool {
	var active *dex.FlowAlreadyStartedError
	var closing *dex.FlowClosingError
	var service *dex.ServiceError
	if errors.As(err, &active) || errors.As(err, &closing) {
		return true
	}
	return errors.As(err, &service) &&
		(service.Code == codes.Unavailable || service.Code == codes.DeadlineExceeded ||
			service.Code == codes.ResourceExhausted)
}

func (c *controller) getProgress(w http.ResponseWriter, r *http.Request) {
	flowID := meter.FlowID(r.PathValue("meter_id"))
	release := c.enterMeter(flowID)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	info, err := c.client.DescribeFlow(ctx, flowID)
	var progress meter.Progress
	if err == nil {
		_, err = c.client.GetAttributes(ctx, flowID, dex.ReadAttribute(meter.RunProgress, &progress))
	}
	cancel()
	release()

	var missing *dex.FlowNotFoundError
	switch {
	case errors.As(err, &missing):
		writeError(w, http.StatusNotFound, "no retained run for this meter")
	case err != nil:
		log.Printf("read progress for %s: %v", flowID, err)
		writeError(w, http.StatusServiceUnavailable, "progress unavailable")
	default:
		writeJSON(w, http.StatusOK, struct {
			FlowID string `json:"flow_id"`
			RunID  string `json:"run_id"`
			Status string `json:"status"`
			meter.Progress
		}{flowID, info.RunID, info.Status.String(), progress})
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
