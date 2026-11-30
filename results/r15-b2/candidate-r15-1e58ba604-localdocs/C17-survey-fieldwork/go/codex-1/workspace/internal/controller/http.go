package controller

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"

	"github.com/superdurable/dex/sdk-go/dex"

	"surveys/internal/process"
)

func Handler(jobs *process.Jobs) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ready"})
	})
	mux.HandleFunc("POST /studies", func(w http.ResponseWriter, r *http.Request) {
		var study process.StudyInput
		if err := decode(w, r, &study); err != nil {
			writeError(w, err)
			return
		}
		admission, err := jobs.StartStudy(r.Context(), study)
		respond(w, http.StatusAccepted, admission, err)
	})
	mux.HandleFunc("GET /studies/{number}", func(w http.ResponseWriter, r *http.Request) {
		state, err := jobs.Study(r.Context(), r.PathValue("number"))
		respond(w, http.StatusOK, state, err)
	})
	mux.HandleFunc("GET /studies/{number}/report", func(w http.ResponseWriter, r *http.Request) {
		report, err := jobs.Report(r.Context(), r.PathValue("number"))
		respond(w, http.StatusOK, report, err)
	})
	mux.HandleFunc("POST /fieldwork", func(w http.ResponseWriter, r *http.Request) {
		var fieldwork process.FieldworkInput
		if err := decode(w, r, &fieldwork); err != nil {
			writeError(w, err)
			return
		}
		admission, err := jobs.StartFieldwork(r.Context(), fieldwork)
		respond(w, http.StatusAccepted, admission, err)
	})
	mux.HandleFunc("GET /fieldwork/{number}", func(w http.ResponseWriter, r *http.Request) {
		attempt, err := attemptQuery(r)
		if err != nil {
			writeError(w, err)
			return
		}
		state, err := jobs.Fieldwork(r.Context(), r.PathValue("number"), attempt)
		respond(w, http.StatusOK, state, err)
	})
	mux.HandleFunc("POST /fieldwork/{number}/stop", func(w http.ResponseWriter, r *http.Request) {
		attempt, err := attemptQuery(r)
		if err != nil {
			writeError(w, err)
			return
		}
		admission, err := jobs.StopFieldwork(r.Context(), r.PathValue("number"), attempt)
		respond(w, http.StatusAccepted, admission, err)
	})
	mux.HandleFunc("POST /fieldwork/{number}/retry", func(w http.ResponseWriter, r *http.Request) {
		var input struct {
			RequestID string `json:"request_id"`
		}
		if err := decode(w, r, &input); err != nil {
			writeError(w, err)
			return
		}
		admission, err := jobs.RetryFieldwork(r.Context(), r.PathValue("number"), input.RequestID)
		respond(w, http.StatusAccepted, admission, err)
	})
	return mux
}

func attemptQuery(r *http.Request) (int, error) {
	value := r.URL.Query().Get("attempt")
	if value == "" {
		return 0, nil
	}
	attempt, err := strconv.Atoi(value)
	if err != nil || attempt < 1 {
		return 0, fmt.Errorf("%w: attempt must be a positive integer", process.ErrInvalid)
	}
	return attempt, nil
}

func decode(w http.ResponseWriter, r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("%w: %v", process.ErrInvalid, err)
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return fmt.Errorf("%w: expected one JSON object", process.ErrInvalid)
	}
	return nil
}

func respond(w http.ResponseWriter, code int, result any, err error) {
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, code, result)
}

func writeError(w http.ResponseWriter, err error) {
	var notFound *dex.FlowNotFoundError
	var busy *dex.RPCLockConflictError
	var closing *dex.FlowClosingError
	var service *dex.ServiceError
	switch {
	case errors.Is(err, process.ErrInvalid):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.As(err, &notFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "job not found"})
	case errors.Is(err, process.ErrPending):
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "pending"})
	case errors.Is(err, process.ErrConflict):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.As(err, &busy), errors.As(err, &closing):
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "job is busy"})
	case errors.As(err, &service):
		slog.Error("Dex request failed", "error", err)
		writeJSON(w, http.StatusBadGateway, map[string]string{"error": "Dex request failed"})
	default:
		slog.Error("controller request failed", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "controller request failed"})
	}
}

func writeJSON(w http.ResponseWriter, code int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Warn("write controller response", "error", err)
	}
}
