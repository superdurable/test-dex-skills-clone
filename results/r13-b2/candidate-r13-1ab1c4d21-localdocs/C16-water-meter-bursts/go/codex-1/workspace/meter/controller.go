package meter

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"
)

type Controller struct {
	client *dex.Client
	flow   *MeterReadings

	mu    sync.Mutex
	tails map[string]chan struct{}
}

func NewController(client *dex.Client, flow *MeterReadings) *Controller {
	return &Controller{client: client, flow: flow, tails: make(map[string]chan struct{})}
}

func flowID(meterID string) string {
	return fmt.Sprintf("water-meter-%x", sha256.Sum256([]byte(meterID)))
}

// admissionTurn queues requests in the order they enter the controller.
// The last request deletes the in-memory entry when it leaves.
func (c *Controller) admissionTurn(id string) func() {
	done := make(chan struct{})
	c.mu.Lock()
	previous := c.tails[id]
	c.tails[id] = done
	c.mu.Unlock()

	if previous != nil {
		<-previous
	}
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.tails[id] == done {
			delete(c.tails, id)
		}
		close(done)
	}
}

func (c *Controller) submit(ctx context.Context, id string, reading Reading) error {
	sequence := strconv.FormatInt(reading.Sequence, 10)
	startID, enqueueID := "start:"+sequence, "enqueue:"+sequence
	initial, err := initialProgress()
	if err != nil {
		return err
	}
	startOptions := dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      &startID,
		Attributes:     []dex.InitialAttributeDef{initial},
	}
	rpcOptions := dex.RPCInvokeOptions{RequestID: &enqueueID}

	// Try the RPC first so a retransmission can replay its receipt even after
	// the run closes. If closure beat a new enqueue, start or find the next run.
	for delay := 10 * time.Millisecond; ; delay = min(2*delay, time.Second) {
		err = c.client.InvokeRPCWithOptions(ctx, id, c.flow.EnqueueReading, reading, nil, rpcOptions)
		if err == nil {
			return nil
		}
		var inactive *dex.FlowNotActiveOrNotFoundError
		var missing *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		if errors.As(err, &inactive) || errors.As(err, &missing) || errors.As(err, &closing) {
			_, err = c.client.StartFlow(ctx, c.flow, id, &reading, startOptions)
			if err == nil {
				return nil
			}
			var alreadyStarted *dex.FlowAlreadyStartedError
			if !errors.As(err, &alreadyStarted) && !retryableAdmission(err) {
				return err
			}
		} else if !retryableAdmission(err) {
			return err
		}
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return fmt.Errorf("admission unconfirmed: %w (last Dex response: %v)", ctx.Err(), err)
		}
	}
}

func retryableAdmission(err error) bool {
	var service *dex.ServiceError
	if !errors.As(err, &service) {
		return false
	}
	switch service.Code {
	case codes.Unavailable, codes.DeadlineExceeded, codes.ResourceExhausted, codes.Aborted:
		return true
	default:
		return false
	}
}

func (c *Controller) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /readings", c.receiveReading)
	mux.HandleFunc("GET /progress", c.readProgress)
	return mux
}

func (c *Controller) receiveReading(w http.ResponseWriter, r *http.Request) {
	// Pointers distinguish a missing field from a valid zero reading.
	var input struct {
		MeterID      string   `json:"meter_id"`
		Sequence     *int64   `json:"sequence"`
		VolumeLiters *float64 `json:"volume_liters"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil || !validMeterID(input.MeterID) ||
		input.Sequence == nil || input.VolumeLiters == nil || *input.VolumeLiters < 0 ||
		decoder.Decode(new(any)) != io.EOF {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected a meter_id, integer sequence and nonnegative volume_liters"})
		return
	}
	reading := Reading{MeterID: input.MeterID, Sequence: *input.Sequence, VolumeLiters: *input.VolumeLiters}
	id := flowID(reading.MeterID)
	release := c.admissionTurn(id)
	defer release()

	// A gateway disconnect does not cancel admission of a fully received reading.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
	defer cancel()
	if err := c.submit(ctx, id, reading); err != nil {
		log.Printf("admitting %s sequence %d: %v", id, reading.Sequence, err)
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "reading acceptance unconfirmed"})
		return
	}
	writeJSON(w, http.StatusAccepted, struct {
		FlowID   string `json:"flow_id"`
		Sequence int64  `json:"sequence"`
	}{FlowID: id, Sequence: reading.Sequence})
}

func (c *Controller) readProgress(w http.ResponseWriter, r *http.Request) {
	meterID := r.URL.Query().Get("meter_id")
	if !validMeterID(meterID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "meter_id is required"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	id := flowID(meterID)
	for ctx.Err() == nil {
		before, err := c.client.DescribeFlow(ctx, id)
		if err != nil {
			var missing *dex.FlowNotFoundError
			if errors.As(err, &missing) {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "meter has no retained run"})
				return
			}
			log.Printf("describing %s: %v", id, err)
			break
		}
		var snapshot Progress
		err = c.client.InvokeRPC(ctx, id, c.flow.GetProgress, nil, &snapshot)
		if err != nil {
			log.Printf("reading progress for %s: %v", id, err)
			break
		}
		after, err := c.client.DescribeFlow(ctx, id)
		if err != nil {
			log.Printf("describing %s: %v", id, err)
			break
		}
		if snapshot.RunID != before.RunID || snapshot.RunID != after.RunID || before.Status != after.Status {
			continue
		}
		writeJSON(w, http.StatusOK, struct {
			Progress
			FlowID string `json:"flow_id"`
			Status string `json:"status"`
		}{Progress: snapshot, FlowID: id, Status: after.Status.String()})
		return
	}
	writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "progress unavailable"})
}

func validMeterID(id string) bool {
	return len(id) <= 256 && strings.TrimSpace(id) != ""
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("writing response: %v", err)
	}
}
