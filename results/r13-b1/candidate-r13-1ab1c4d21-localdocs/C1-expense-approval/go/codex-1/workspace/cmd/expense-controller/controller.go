package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"

	"expenseclaims/claims"

	"github.com/superdurable/dex/sdk-go/dex"
)

type controller struct {
	service *claims.Service
}

func (c controller) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /claims", c.submit)
	mux.HandleFunc("GET /claims/{number}", c.get)
	mux.HandleFunc("POST /claims/{number}/decisions", c.decide)
	return mux
}

func (c controller) submit(w http.ResponseWriter, r *http.Request) {
	actor, ok := readActor(w, r)
	if !ok {
		return
	}
	var claim claims.Claim
	if !readJSON(w, r, &claim) {
		return
	}
	if err := claim.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if actor != claim.Employee {
		writeError(w, http.StatusForbidden, "caller must be the submitting employee")
		return
	}
	if err := c.service.Submit(r.Context(), claim); err != nil {
		var exists *dex.FlowAlreadyStartedError
		if errors.As(err, &exists) {
			writeError(w, http.StatusConflict, "claim number is already in use")
			return
		}
		serviceError(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, struct {
		Number string `json:"claim_number"`
	}{claim.Number})
}

func (c controller) get(w http.ResponseWriter, r *http.Request) {
	actor, ok := readActor(w, r)
	if !ok {
		return
	}
	state, err := c.service.Get(r.Context(), r.PathValue("number"))
	if err != nil {
		serviceError(w, err)
		return
	}
	if !state.CanRead(actor) {
		writeError(w, http.StatusForbidden, "caller is not a participant in this claim")
		return
	}
	writeJSON(w, http.StatusOK, state)
}

func (c controller) decide(w http.ResponseWriter, r *http.Request) {
	actor, ok := readActor(w, r)
	if !ok {
		return
	}
	var decision claims.Decision
	if !readJSON(w, r, &decision) {
		return
	}
	if err := decision.Validate(); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	key := r.Header.Get("Idempotency-Key")
	if len(key) > 256 {
		writeError(w, http.StatusBadRequest, "Idempotency-Key is limited to 256 bytes")
		return
	}
	result, err := c.service.Decide(r.Context(), r.PathValue("number"), claims.DecisionRequest{
		Decision: decision, Actor: actor,
	}, key)
	if err != nil {
		serviceError(w, err)
		return
	}

	status := http.StatusOK
	switch {
	case result.Reason == "actor_not_assigned":
		status = http.StatusForbidden
	case !result.Accepted:
		status = http.StatusConflict
	}
	writeJSON(w, status, result)
}

func readActor(w http.ResponseWriter, r *http.Request) (string, bool) {
	actors := r.Header.Values("X-Actor")
	if len(actors) != 1 || !claims.ValidIdentity(actors[0]) {
		writeError(w, http.StatusUnauthorized, "a valid X-Actor is required")
		return "", false
	}
	return actors[0], true
}

func readJSON(w http.ResponseWriter, r *http.Request, output any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(output); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return false
	}
	if err := decoder.Decode(new(json.RawMessage)); err != io.EOF {
		writeError(w, http.StatusBadRequest, "send one JSON object")
		return false
	}
	return true
}

func serviceError(w http.ResponseWriter, err error) {
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notFound) {
		writeError(w, http.StatusNotFound, "claim not found")
		return
	}
	log.Printf("Dex operation: %v", err)
	if errors.Is(err, context.DeadlineExceeded) {
		writeError(w, http.StatusGatewayTimeout, "Dex request timed out")
		return
	}
	writeError(w, http.StatusServiceUnavailable, "Dex could not complete the request")
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("write response: %v", err)
	}
}
