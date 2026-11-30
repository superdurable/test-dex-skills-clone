package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"travelassistant/conversation"
)

type controller struct {
	client    *dex.Client
	flow      *conversation.TravelConversation
	archive   *conversation.Archive
	taskQueue string
	worker    *dex.Worker
}

func (c controller) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", c.health)
	mux.HandleFunc("POST /conversations/{employee}", c.start)
	mux.HandleFunc("GET /conversations/{employee}", c.state)
	mux.HandleFunc("POST /conversations/{employee}/messages", c.send)
	mux.HandleFunc("POST /conversations/{employee}/approval", c.approval)
	mux.HandleFunc("POST /conversations/{employee}/stop", c.stop)
	mux.HandleFunc("PUT /conversations/{employee}/model", c.model)
	mux.HandleFunc("GET /conversations/{employee}/history", c.history)
	mux.HandleFunc("GET /conversations/{employee}/stream", c.stream)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		_, pattern := mux.Handler(r)
		if pattern != "GET /conversations/{employee}/stream" {
			ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
			defer cancel()
			r = r.WithContext(ctx)
		}
		mux.ServeHTTP(w, r)
	})
}

func (c controller) health(w http.ResponseWriter, _ *http.Request) {
	if !c.worker.PullRegistrationState().IsReady {
		writeError(w, http.StatusServiceUnavailable, "dex_worker_unavailable")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ready": true})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("writing HTTP response: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func backendError(w http.ResponseWriter, err error) {
	var missing *dex.FlowNotFoundError
	var existing *dex.FlowAlreadyStartedError
	switch {
	case errors.As(err, &missing):
		writeError(w, http.StatusNotFound, "conversation_not_found")
	case errors.As(err, &existing):
		writeError(w, http.StatusConflict, "conversation_already_exists")
	default:
		log.Printf("Dex or archive call: %v", err)
		writeError(w, http.StatusServiceUnavailable, "backend_unavailable")
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, value any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err == nil {
		var extra json.RawMessage
		if decoder.Decode(&extra) == io.EOF {
			return true
		}
	}
	writeError(w, http.StatusBadRequest, "invalid_json_body")
	return false
}

func employeeID(w http.ResponseWriter, r *http.Request) (string, bool) {
	id := r.PathValue("employee")
	if id == "" || len(id) > 128 || id != strings.TrimSpace(id) || strings.ContainsAny(id, "/\x00\r\n") {
		writeError(w, http.StatusBadRequest, "invalid_employee")
		return "", false
	}
	return id, true
}

func (c controller) start(w http.ResponseWriter, r *http.Request) {
	employee, ok := employeeID(w, r)
	if !ok {
		return
	}
	flowID := conversation.FlowID(employee)
	options, err := conversation.StartOptions(employee, c.taskQueue)
	if err != nil {
		backendError(w, err)
		return
	}
	runID, err := c.client.StartFlow(r.Context(), c.flow, flowID, nil, options)
	if err != nil {
		backendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"flow_id": flowID, "run_id": runID})
}

func (c controller) invoke(w http.ResponseWriter, r *http.Request, method, input, output any) bool {
	employee, ok := employeeID(w, r)
	if !ok {
		return false
	}
	options := dex.RPCInvokeOptions{}
	if key := r.Header.Get("Idempotency-Key"); key != "" && r.Method != http.MethodGet {
		if len(key) > 128 {
			writeError(w, http.StatusBadRequest, "invalid_idempotency_key")
			return false
		}
		requestID := r.Method + " " + r.Pattern + " " + key
		options.RequestID = &requestID
	}
	flowID := conversation.FlowID(employee)
	delay := 20 * time.Millisecond
	for {
		err := c.client.InvokeRPCWithOptions(r.Context(), flowID, method, input, output, options)
		if err == nil {
			return true
		}
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) || r.Context().Err() != nil {
			backendError(w, err)
			return false
		}
		// A lock conflict ends before the handler runs.
		timer := time.NewTimer(delay)
		select {
		case <-r.Context().Done():
			timer.Stop()
			backendError(w, r.Context().Err())
			return false
		case <-timer.C:
			delay = min(2*delay, 250*time.Millisecond)
		}
	}
}

func (c controller) state(w http.ResponseWriter, r *http.Request) {
	var state conversation.State
	if c.invoke(w, r, c.flow.GetState, nil, &state) {
		writeJSON(w, http.StatusOK, state)
	}
}

func (c controller) send(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Text string `json:"text"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	var result conversation.SendResult
	if c.invoke(w, r, c.flow.SendMessage, input.Text, &result) {
		status := resultStatus(result.ActionResult)
		if result.Applied {
			status = http.StatusAccepted
		}
		writeJSON(w, status, result)
	}
}

func (c controller) approval(w http.ResponseWriter, r *http.Request) {
	var input struct {
		RequestID string `json:"request_id"`
		Approved  *bool  `json:"approved"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	if input.RequestID == "" || input.Approved == nil {
		writeError(w, http.StatusBadRequest, "request_id_and_approved_required")
		return
	}
	var result conversation.ActionResult
	decision := conversation.ApprovalDecision{RequestID: input.RequestID, Approved: *input.Approved}
	if c.invoke(w, r, c.flow.DecideApproval, decision, &result) {
		writeJSON(w, resultStatus(result), result)
	}
}

func (c controller) stop(w http.ResponseWriter, r *http.Request) {
	var input struct {
		TurnID uint64 `json:"turn_id"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	if input.TurnID == 0 {
		writeError(w, http.StatusBadRequest, "turn_id_required")
		return
	}
	var result conversation.ActionResult
	if c.invoke(w, r, c.flow.StopAnswer, input.TurnID, &result) {
		writeJSON(w, resultStatus(result), result)
	}
}

func (c controller) model(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Model string `json:"model"`
	}
	if !readJSON(w, r, &input) {
		return
	}
	var result conversation.ActionResult
	if c.invoke(w, r, c.flow.ChangeModel, input.Model, &result) {
		writeJSON(w, resultStatus(result), result)
	}
}

func resultStatus(result conversation.ActionResult) int {
	if result.Applied {
		return http.StatusOK
	}
	switch result.Reason {
	case "invalid_message", "invalid_model":
		return http.StatusBadRequest
	case "queue_full":
		return http.StatusTooManyRequests
	default:
		return http.StatusConflict
	}
}

func (c controller) history(w http.ResponseWriter, r *http.Request) {
	var before uint64
	limit := 20
	var err error
	if value := r.URL.Query().Get("before"); value != "" {
		before, err = strconv.ParseUint(value, 10, 64)
		if err != nil || before == 0 {
			writeError(w, http.StatusBadRequest, "invalid_before")
			return
		}
	}
	if value := r.URL.Query().Get("limit"); value != "" {
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 50 {
			writeError(w, http.StatusBadRequest, "limit_must_be_1_to_50")
			return
		}
	}
	var state conversation.State
	if !c.invoke(w, r, c.flow.GetState, nil, &state) {
		return
	}
	page, err := c.archive.Page(state.RunID, state.ArchivedThrough, before, limit)
	if err != nil {
		backendError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (c controller) stream(w http.ResponseWriter, r *http.Request) {
	employee, ok := employeeID(w, r)
	if !ok {
		return
	}
	var turnID uint64
	var err error
	if value := r.URL.Query().Get("turn_id"); value != "" {
		turnID, err = strconv.ParseUint(value, 10, 64)
		if err != nil || turnID == 0 {
			writeError(w, http.StatusBadRequest, "invalid_turn_id")
			return
		}
	}
	token := r.Header.Get("Last-Event-ID")
	if token == "" {
		token = r.URL.Query().Get("resume")
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming_unavailable")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("X-Accel-Buffering", "no")
	if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil {
		return
	}
	flusher.Flush()

	flowID := conversation.FlowID(employee)
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Minute)
	defer cancel()
	for ctx.Err() == nil {
		readCtx, stop := context.WithTimeout(ctx, 10*time.Second)
		var progress conversation.Progress
		message, err := c.client.ReadStream(readCtx, flowID, conversation.LiveAnswer, token, &progress)
		stop()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			var timeout *dex.LongPollTimeoutError
			if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &timeout) {
				if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
					return
				}
				flusher.Flush()
				continue
			}
			log.Printf("stream read: %v", err)
			fmt.Fprint(w, "event: stream-error\ndata: {\"error\":\"stream_unavailable\"}\n\n")
			flusher.Flush()
			return
		}
		token = message.ResumeToken
		if turnID != 0 && progress.TurnID != turnID {
			continue
		}
		data, err := json.Marshal(progress)
		if err != nil {
			return
		}
		if _, err := fmt.Fprintf(w, "id: %s\nevent: answer\ndata: %s\n\n", token, data); err != nil {
			return
		}
		flusher.Flush()
	}
}
