package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"survey/internal/workflow"
)

func controller(app *workflow.Services, ready func() bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if !ready() {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unavailable"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ready"})
	})
	mux.HandleFunc("POST /studies", func(w http.ResponseWriter, r *http.Request) {
		var input workflow.StudyRequest
		if !decode(w, r, &input) {
			return
		}
		runID, err := app.StartStudy(r.Context(), input)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, map[string]string{"study_number": input.Number, "run_id": runID})
	})
	mux.HandleFunc("GET /studies/{number}", func(w http.ResponseWriter, r *http.Request) {
		result, err := app.ReadStudy(r.Context(), r.PathValue("number"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, result)
	})
	mux.HandleFunc("GET /studies/{number}/report", func(w http.ResponseWriter, r *http.Request) {
		result, err := app.ReadStudy(r.Context(), r.PathValue("number"))
		if err != nil {
			writeError(w, err)
			return
		}
		if result.Report == nil {
			writeError(w, fmt.Errorf("%w: study report is unavailable while study status is %s", workflow.ErrConflict, result.Phase))
			return
		}
		writeJSON(w, http.StatusOK, result.Report)
	})
	mux.HandleFunc("POST /fieldwork", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			workflow.FieldworkRequest
			Reference string `json:"reference"`
		}
		if !decode(w, r, &input) {
			return
		}
		result, err := app.StartFieldwork(r.Context(), input.FieldworkRequest, input.Reference)
		if err == nil && result.Status == "different_request" {
			err = fmt.Errorf("%w: an active attempt has different details", workflow.ErrConflict)
		}
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, result)
	})
	mux.HandleFunc("GET /fieldwork/{number}", func(w http.ResponseWriter, r *http.Request) {
		result, err := app.ReadFieldwork(r.Context(), r.PathValue("number"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, result)
	})
	mux.HandleFunc("POST /fieldwork/{number}/retry", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Reference string `json:"reference"`
		}
		if !decode(w, r, &input) {
			return
		}
		result, err := app.RetryFieldwork(r.Context(), r.PathValue("number"), input.Reference)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, result)
	})
	mux.HandleFunc("POST /fieldwork/{number}/stop", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			Reference string `json:"reference"`
		}
		if !decode(w, r, &input) {
			return
		}
		result, err := app.StopFieldwork(r.Context(), r.PathValue("number"), input.Reference)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, result)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func decode(w http.ResponseWriter, r *http.Request, value any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		writeError(w, fmt.Errorf("%w: %v", workflow.ErrInvalid, err))
		return false
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		writeError(w, fmt.Errorf("%w: expected a single JSON object", workflow.ErrInvalid))
		return false
	}
	return true
}

func writeError(w http.ResponseWriter, err error) {
	status := http.StatusServiceUnavailable
	var missing *dex.FlowNotFoundError
	var inactive *dex.FlowNotActiveOrNotFoundError
	var alreadyStarted *dex.FlowAlreadyStartedError
	switch {
	case errors.Is(err, workflow.ErrInvalid):
		status = http.StatusBadRequest
	case errors.Is(err, workflow.ErrNotFound), errors.As(err, &missing), errors.As(err, &inactive):
		status = http.StatusNotFound
	case errors.Is(err, workflow.ErrConflict), errors.As(err, &alreadyStarted):
		status = http.StatusConflict
	case errors.Is(err, context.DeadlineExceeded):
		status = http.StatusGatewayTimeout
	}
	message := err.Error()
	if status >= 500 {
		log.Printf("controller request: %v", err)
		if !errors.Is(err, workflow.ErrBusy) {
			message = "workflow service unavailable"
		}
	}
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("write controller response: %v", err)
	}
}
