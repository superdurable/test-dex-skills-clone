package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/superdurable/dex/sdk-go/dex"
	"travelassistant/travel"
)

type controller struct {
	client  *dex.Client
	worker  *dex.Worker
	flow    *travel.TravelConversation
	archive *travel.Archive
}

func (c *controller) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", c.health)
	mux.HandleFunc("POST /conversations/{employee}", c.start)
	mux.HandleFunc("GET /conversations/{employee}", c.state)
	mux.HandleFunc("POST /conversations/{employee}/messages", c.send)
	mux.HandleFunc("POST /conversations/{employee}/approval", c.approve)
	mux.HandleFunc("POST /conversations/{employee}/stop", c.stop)
	mux.HandleFunc("PUT /conversations/{employee}/model", c.model)
	mux.HandleFunc("GET /conversations/{employee}/history", c.history)
	mux.HandleFunc("GET /conversations/{employee}/events", c.events)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func (c *controller) health(w http.ResponseWriter, _ *http.Request) {
	if !c.worker.PullRegistrationState().IsReady {
		problem(w, http.StatusServiceUnavailable, "Dex Worker is unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ready": true})
}

func (c *controller) start(w http.ResponseWriter, r *http.Request) {
	employee := r.PathValue("employee")
	if employee == "" || len(employee) > 256 || strings.TrimSpace(employee) != employee ||
		strings.Contains(employee, "/") || strings.ContainsFunc(employee, unicode.IsControl) {
		problem(w, http.StatusBadRequest, "employee must be a valid, nonempty identity")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	id := travel.FlowID(employee)
	requestID := "open-" + id
	initial, err := travel.InitialState(employee)
	if err != nil {
		backendError(w, err)
		return
	}
	run, err := c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{
		Attributes: initial, IDReusePolicy: dex.IDReuseDisallow,
		RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	if err != nil {
		backendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"employee": employee, "flow_id": id, "run_id": run})
}

func (c *controller) snapshot(ctx context.Context, id string) (travel.Snapshot, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	var snapshot travel.Snapshot
	err := c.client.InvokeRPC(ctx, id, c.flow.GetConversation, nil, &snapshot)
	return snapshot, err
}

func (c *controller) state(w http.ResponseWriter, r *http.Request) {
	snapshot, err := c.snapshot(r.Context(), employeeFlow(r))
	if err != nil {
		backendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snapshot)
}

func (c *controller) send(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Text string `json:"text"`
	}
	if readJSON(w, r, &input) {
		c.action(w, r, "send", c.flow.SendMessage, input.Text, http.StatusAccepted)
	}
}

func (c *controller) approve(w http.ResponseWriter, r *http.Request) {
	var input travel.ApprovalDecision
	if readJSON(w, r, &input) {
		if input.RequestID == "" || input.Approve == nil {
			problem(w, http.StatusBadRequest, "request_id and approve are required")
			return
		}
		c.action(w, r, "approval", c.flow.DecideApproval, input, http.StatusOK)
	}
}

func (c *controller) stop(w http.ResponseWriter, r *http.Request) {
	var input struct {
		TurnID uint64 `json:"turn_id"`
	}
	if readJSON(w, r, &input) {
		if input.TurnID == 0 {
			problem(w, http.StatusBadRequest, "turn_id is required")
			return
		}
		c.action(w, r, "stop", c.flow.StopAnswer, input.TurnID, http.StatusOK)
	}
}

func (c *controller) model(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Model string `json:"model"`
	}
	if readJSON(w, r, &input) {
		if input.Model != "fast" && input.Model != "careful" {
			problem(w, http.StatusBadRequest, "model must be fast or careful")
			return
		}
		c.action(w, r, "model", c.flow.SetModel, input.Model, http.StatusOK)
	}
}

func (c *controller) action(w http.ResponseWriter, r *http.Request, name string, rpc, input any, success int) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	var options dex.RPCInvokeOptions
	if key := r.Header.Get("Idempotency-Key"); key != "" {
		if len(key) > 256 {
			problem(w, http.StatusBadRequest, "Idempotency-Key is too long")
			return
		}
		key = name + ":" + key
		options.RequestID = &key
	}
	var result travel.ActionResult
	delay := 10 * time.Millisecond
	for {
		err := c.client.InvokeRPCWithOptions(ctx, employeeFlow(r), rpc, input, &result, options)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			if err != nil {
				backendError(w, err)
				return
			}
			break
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			backendError(w, ctx.Err())
			return
		case <-timer.C:
		}
		delay = min(delay*2, 200*time.Millisecond)
	}
	if !result.Accepted {
		writeJSON(w, http.StatusConflict, result)
		return
	}
	writeJSON(w, success, result)
}

type historyPage struct {
	Messages       []travel.Message `json:"messages"`
	SavedThrough   uint64           `json:"saved_through"`
	NextAfter      uint64           `json:"next_after,omitempty"`
	PreviousBefore uint64           `json:"previous_before,omitempty"`
}

func (c *controller) history(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	limit, err := pageNumber(query.Get("limit"), 50)
	if err != nil || limit < 1 || limit > 100 {
		problem(w, http.StatusBadRequest, "limit must be between 1 and 100")
		return
	}
	after, afterErr := pageNumber(query.Get("after"), 0)
	before, beforeErr := pageNumber(query.Get("before"), 0)
	if afterErr != nil || beforeErr != nil || (query.Has("after") && query.Has("before")) ||
		(query.Has("before") && before == 0) || (query.Has("after") && query.Get("after") == "") {
		problem(w, http.StatusBadRequest, "supply one valid exclusive after or before sequence")
		return
	}
	snapshot, err := c.snapshot(r.Context(), employeeFlow(r))
	if err != nil {
		backendError(w, err)
		return
	}
	last := snapshot.SavedThrough
	var first uint64 = 1
	if query.Has("after") {
		first = min(after, last) + 1
		last = min(last, first+limit-1)
	} else {
		if before != 0 {
			last = min(last, before-1)
		}
		if last >= limit {
			first = last - limit + 1
		}
	}
	messages, err := c.archive.ReadRange(snapshot, first, last)
	if err != nil {
		backendError(w, err)
		return
	}
	page := historyPage{Messages: messages, SavedThrough: snapshot.SavedThrough}
	if len(messages) > 0 {
		if first > 1 {
			page.PreviousBefore = first
		}
		if last < snapshot.SavedThrough {
			page.NextAfter = last
		}
	}
	writeJSON(w, http.StatusOK, page)
}

func pageNumber(value string, defaultValue uint64) (uint64, error) {
	if value == "" {
		return defaultValue, nil
	}
	return strconv.ParseUint(value, 10, 64)
}

func (c *controller) events(w http.ResponseWriter, r *http.Request) {
	flowID := employeeFlow(r)
	if _, err := c.snapshot(r.Context(), flowID); err != nil {
		backendError(w, err)
		return
	}
	cursor := r.Header.Get("Last-Event-ID")
	if cursor == "" {
		cursor = r.URL.Query().Get("after")
	}
	if strings.ContainsAny(cursor, "\r\n") || len(cursor) > 1024 {
		problem(w, http.StatusBadRequest, "invalid stream cursor")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	stream := http.NewResponseController(w)
	if _, err := io.WriteString(w, ": connected\n\n"); err != nil || stream.Flush() != nil {
		return
	}
	for r.Context().Err() == nil {
		var draft travel.Draft
		poll, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		message, err := c.client.ReadStream(poll, flowID, travel.AnswerStream, cursor, &draft)
		deadline := errors.Is(poll.Err(), context.DeadlineExceeded)
		cancel()
		if err != nil {
			var longPoll *dex.LongPollTimeoutError
			if r.Context().Err() != nil {
				return
			}
			if deadline || errors.As(err, &longPoll) {
				if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil || stream.Flush() != nil {
					return
				}
				continue
			}
			_, _ = io.WriteString(w, "event: stream-error\ndata: {\"error\":\"refresh saved state and reconnect\"}\n\n")
			_ = stream.Flush()
			return
		}
		cursor = message.ResumeToken
		data, err := json.Marshal(draft)
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "id: %s\nevent: draft\ndata: %s\n\n", cursor, data); err != nil || stream.Flush() != nil {
			return
		}
	}
}

func employeeFlow(r *http.Request) string { return travel.FlowID(r.PathValue("employee")) }

func readJSON(w http.ResponseWriter, r *http.Request, value any) bool {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		problem(w, http.StatusUnsupportedMediaType, "send application/json")
		return false
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(value) != nil || decoder.Decode(new(any)) != io.EOF {
		problem(w, http.StatusBadRequest, "invalid JSON request")
		return false
	}
	return true
}

func backendError(w http.ResponseWriter, err error) {
	var missing *dex.FlowNotFoundError
	var inactive *dex.FlowNotActiveOrNotFoundError
	switch {
	case errors.As(err, &missing):
		problem(w, http.StatusNotFound, "conversation does not exist")
	case errors.As(err, &inactive):
		problem(w, http.StatusConflict, "conversation is unavailable for changes")
	default:
		log.Printf("controller operation: %v", err)
		problem(w, http.StatusServiceUnavailable, "operation unavailable; refresh conversation state")
	}
}

func problem(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
