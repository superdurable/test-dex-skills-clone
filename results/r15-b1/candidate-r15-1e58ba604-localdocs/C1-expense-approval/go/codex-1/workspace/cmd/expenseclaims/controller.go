package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"expenseclaims/claims"
)

type controller struct {
	service *claims.Service
}

func (controller controller) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", withRequestContext(controller.submit))
	mux.HandleFunc("GET /claims/{number}", withRequestContext(controller.get))
	mux.HandleFunc("POST /claims/{number}/decision", withRequestContext(controller.decide))
	return mux
}

func withRequestContext(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.TrimSpace(r.Header.Get("X-Actor-ID")) == "" {
			writeError(w, http.StatusUnauthorized, "X-Actor-ID is required")
			return
		}
		if number := r.PathValue("number"); number != "" && !claims.ValidClaimNumber(number) {
			writeError(w, http.StatusBadRequest, "invalid claim_number")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		next(w, r.WithContext(ctx))
	}
}

func (controller controller) submit(w http.ResponseWriter, r *http.Request) {
	var claim claims.Claim
	if err := decodeBody(w, r, &claim); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := claim.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if claim.Employee != r.Header.Get("X-Actor-ID") {
		writeError(w, http.StatusForbidden, "employee must match X-Actor-ID")
		return
	}
	flowID, err := controller.service.Submit(r.Context(), claim)
	if err != nil {
		handleError(w, err)
		return
	}
	w.Header().Set("Location", "/claims/"+claim.Number)
	writeJSON(w, http.StatusAccepted, map[string]string{"claim_number": claim.Number, "flow_id": flowID})
}

func (controller controller) get(w http.ResponseWriter, r *http.Request) {
	state, err := controller.service.Get(r.Context(), r.PathValue("number"), r.Header.Get("X-Actor-ID"))
	if err != nil {
		handleError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, state)
}

func (controller controller) decide(w http.ResponseWriter, r *http.Request) {
	var decision claims.Decision
	if err := decodeBody(w, r, &decision); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := decision.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	key := r.Header.Get("Idempotency-Key")
	if key == "" {
		key = rand.Text()
	}
	w.Header().Set("Idempotency-Key", key)
	result, err := controller.service.Decide(r.Context(), r.PathValue("number"), r.Header.Get("X-Actor-ID"), key, decision)
	if err != nil {
		handleError(w, err)
		return
	}
	code := http.StatusOK
	if !result.Accepted {
		code = http.StatusConflict
	}
	writeJSON(w, code, result)
}

func decodeBody(w http.ResponseWriter, r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		return errors.New("request must contain one JSON object")
	}
	return nil
}

func handleError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, claims.ErrClaimNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, claims.ErrForbidden):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, claims.ErrClaimExists):
		writeError(w, http.StatusConflict, err.Error())
	default:
		slog.Error("Dex request failed", "error", err)
		writeError(w, http.StatusServiceUnavailable, "Dex request failed; retry using the same submission or decision key")
	}
}

func writeError(w http.ResponseWriter, code int, message string) {
	writeJSON(w, code, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, code int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		slog.Warn("write controller response", "error", err)
	}
}
