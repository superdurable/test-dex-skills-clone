package controller

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"smartwater/internal/meter"
)

func (c *Controller) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /readings", c.submitReading)
	mux.HandleFunc("GET /meters/{meterID}/progress", c.readProgress)
	return mux
}

func (c *Controller) submitReading(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MeterID      string   `json:"meter_id"`
		Sequence     *int64   `json:"sequence"`
		VolumeLiters *float64 `json:"volume_liters"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
	err := decoder.Decode(&body)
	if err != nil || decoder.Decode(new(json.RawMessage)) != io.EOF ||
		strings.TrimSpace(body.MeterID) == "" || body.Sequence == nil || body.VolumeLiters == nil {
		writeError(w, http.StatusBadRequest, "expected meter_id, integer sequence, and numeric volume_liters")
		return
	}

	reading := meter.Reading{MeterID: body.MeterID, Sequence: *body.Sequence, VolumeLiters: *body.VolumeLiters}
	if err := c.Submit(r.Context(), reading); err != nil {
		log.Printf("admit reading: %v", err)
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusServiceUnavailable, "admission unconfirmed; retry the same reading")
		return
	}
	writeJSON(w, http.StatusAccepted, struct {
		MeterID  string `json:"meter_id"`
		Sequence int64  `json:"sequence"`
	}{MeterID: reading.MeterID, Sequence: reading.Sequence})
}

func (c *Controller) readProgress(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	progress, err := c.Progress(ctx, r.PathValue("meterID"))
	var missing *dex.FlowNotFoundError
	switch {
	case errors.As(err, &missing):
		writeError(w, http.StatusNotFound, "no retained run for this meter")
	case err != nil:
		log.Printf("read progress: %v", err)
		writeError(w, http.StatusServiceUnavailable, "progress unavailable")
	default:
		writeJSON(w, http.StatusOK, progress)
	}
}

func writeError(w http.ResponseWriter, status int, detail string) {
	writeJSON(w, status, struct {
		Error string `json:"error"`
	}{Error: detail})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
