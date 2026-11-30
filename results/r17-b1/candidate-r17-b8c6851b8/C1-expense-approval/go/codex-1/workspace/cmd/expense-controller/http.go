package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"expenseclaims/expense"

	"github.com/superdurable/dex/sdk-go/dex"
)

type claimHandler func(http.ResponseWriter, *http.Request, string)

func routes(controller expense.Controller, worker *dex.Worker) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if !worker.PullRegistrationState().IsReady {
			writeError(w, http.StatusServiceUnavailable, "Dex worker is unavailable")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /claims", withActor(func(w http.ResponseWriter, r *http.Request, actor string) {
		var claim expense.Claim
		if !readJSON(w, r, &claim) {
			return
		}
		if err := claim.Validate(); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		if err := controller.Submit(r.Context(), actor, claim); err != nil {
			writeControllerError(w, err)
			return
		}
		writeJSON(w, http.StatusAccepted, struct {
			ClaimNumber string `json:"claim_number"`
		}{ClaimNumber: claim.Number})
	}))
	mux.HandleFunc("GET /claims/{number}", withActor(func(w http.ResponseWriter, r *http.Request, actor string) {
		state, err := controller.Get(r.Context(), actor, r.PathValue("number"))
		if err != nil {
			writeControllerError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, state)
	}))
	mux.HandleFunc("POST /claims/{number}/decision", withActor(func(w http.ResponseWriter, r *http.Request, actor string) {
		var decision expense.Decision
		if !readJSON(w, r, &decision) {
			return
		}
		if err := decision.Validate(); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		result, err := controller.Decide(
			r.Context(), actor, r.PathValue("number"), r.Header.Get("Idempotency-Key"), decision,
		)
		if err != nil {
			writeControllerError(w, err)
			return
		}
		code := http.StatusOK
		if !result.Accepted {
			code = http.StatusConflict
			if result.Reason == expense.DecisionForbidden {
				code = http.StatusForbidden
			}
		}
		writeJSON(w, code, result)
	}))
	return mux
}

func withActor(handler claimHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		actor := strings.TrimSpace(r.Header.Get("X-Actor"))
		if actor == "" {
			writeError(w, http.StatusUnauthorized, "X-Actor is required")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		defer cancel()
		handler(w, r.WithContext(ctx), actor)
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, output any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(output); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return false
	}
	if err := decoder.Decode(new(json.RawMessage)); !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "request must contain one JSON object")
		return false
	}
	return true
}

func writeControllerError(w http.ResponseWriter, err error) {
	var (
		duplicate *dex.FlowAlreadyStartedError
		notFound  *dex.FlowNotFoundError
		notActive *dex.FlowNotActiveOrNotFoundError
	)
	switch {
	case errors.Is(err, expense.ErrForbidden):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.As(err, &duplicate):
		writeError(w, http.StatusConflict, "claim number already belongs to a different submission")
	case errors.As(err, &notFound), errors.As(err, &notActive):
		writeError(w, http.StatusNotFound, "claim is unavailable")
	default:
		log.Printf("Dex request failed: %v", err)
		writeError(w, http.StatusServiceUnavailable, "request outcome unavailable")
	}
}

func writeError(w http.ResponseWriter, code int, message string) {
	writeJSON(w, code, struct {
		Error string `json:"error"`
	}{Error: message})
}

func writeJSON(w http.ResponseWriter, code int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	if err := json.NewEncoder(w).Encode(data); err != nil {
		log.Printf("write HTTP response: %v", err)
	}
}
