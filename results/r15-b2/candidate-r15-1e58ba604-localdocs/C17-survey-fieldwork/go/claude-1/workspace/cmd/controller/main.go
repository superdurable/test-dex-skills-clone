// Command controller starts the fieldwork Worker and serves a small JSON API
// that starts studies, triggers every user action and reads their state.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"fieldwork/process"

	"github.com/superdurable/dex/sdk-go/dex"
)

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func write(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, err error) {
	write(w, code, map[string]string{"error": err.Error()})
}

type studyRequest struct {
	StudyNumber   string   `json:"study_number"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

type fieldworkRequest struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id"`
	Questionnaire   string `json:"questionnaire"`
	Reference       string `json:"reference,omitempty"`
}

func main() {
	panelURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if panelURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	app, err := process.StartApp(env("DEX_SERVER_ADDRESS", "127.0.0.1:8801"), panelURL, env("CACHE_DIR", ".local/blobcache"))
	if err != nil {
		log.Fatalf("start: %v", err)
	}
	ctxOf := func(r *http.Request) (context.Context, context.CancelFunc) {
		return context.WithTimeout(r.Context(), 60*time.Second)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { write(w, 200, map[string]string{"status": "ok"}) })

	// Start a study.
	mux.HandleFunc("POST /studies", func(w http.ResponseWriter, r *http.Request) {
		var req studyRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			fail(w, 400, err)
			return
		}
		ctx, cancel := ctxOf(r)
		defer cancel()
		in := process.StudyInput{StudyNumber: req.StudyNumber, Questionnaire: req.Questionnaire, Kind: req.Kind, Panels: req.Panels}
		runID, err := app.StartStudy(ctx, in)
		var already *dex.FlowAlreadyStartedError
		switch {
		case errors.As(err, &already):
			fail(w, 409, errors.New("study number is already used by a different request"))
		case err != nil && in.Validate() != nil:
			fail(w, 400, err)
		case err != nil:
			fail(w, 502, err)
		default:
			write(w, 202, map[string]string{"study_number": in.StudyNumber, "run_id": runID})
		}
	})
	// Read a study: state, per-panel progress and report when closed.
	mux.HandleFunc("GET /studies/{number}", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := ctxOf(r)
		defer cancel()
		v, ok, err := app.ReadStudy(ctx, r.PathValue("number"))
		switch {
		case err != nil:
			fail(w, 502, err)
		case !ok:
			fail(w, 404, errors.New("no such study"))
		default:
			write(w, 200, v)
		}
	})
	// Researchers read the report.
	mux.HandleFunc("GET /studies/{number}/report", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := ctxOf(r)
		defer cancel()
		v, ok, err := app.ReadStudy(ctx, r.PathValue("number"))
		switch {
		case err != nil:
			fail(w, 502, err)
		case !ok:
			fail(w, 404, errors.New("no such study"))
		case v.Report == nil:
			write(w, 409, map[string]any{"error": "the study has not closed yet", "status": v.Status})
		default:
			write(w, 200, v.Report)
		}
	})
	// Start (or retry) fieldwork directly by its number.
	startFW := func(w http.ResponseWriter, r *http.Request) {
		var req fieldworkRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			fail(w, 400, err)
			return
		}
		if n := r.PathValue("number"); n != "" {
			req.FieldworkNumber = n
		}
		if req.FieldworkNumber == "" || req.PanelID == "" || req.Questionnaire == "" {
			fail(w, 400, errors.New("fieldwork_number, panel_id and questionnaire are required"))
			return
		}
		ctx, cancel := ctxOf(r)
		defer cancel()
		runID, err := app.StartFieldwork(ctx, process.FieldworkInput{FieldworkNumber: req.FieldworkNumber, PanelID: req.PanelID, Questionnaire: req.Questionnaire}, req.Reference)
		var conflict *process.FieldworkConflictError
		switch {
		case errors.As(err, &conflict):
			fail(w, 409, err)
		case err != nil:
			fail(w, 502, err)
		default:
			write(w, 202, map[string]string{"fieldwork_number": req.FieldworkNumber, "run_id": runID})
		}
	}
	mux.HandleFunc("POST /fieldwork", startFW)
	mux.HandleFunc("POST /fieldwork/{number}/retry", startFW)
	mux.HandleFunc("GET /fieldwork/{number}", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := ctxOf(r)
		defer cancel()
		v, err := app.ReadFieldwork(ctx, r.PathValue("number"), "")
		switch {
		case err != nil:
			fail(w, 502, err)
		case v.FlowStatus == "not_found":
			fail(w, 404, errors.New("no such fieldwork"))
		default:
			write(w, 200, v)
		}
	})
	mux.HandleFunc("POST /fieldwork/{number}/stop", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := ctxOf(r)
		defer cancel()
		st, err := app.StopFieldwork(ctx, r.PathValue("number"))
		if err != nil {
			fail(w, 502, err)
			return
		}
		write(w, 200, st)
	})

	addr := env("CONTROLLER_ADDR", "127.0.0.1:8090")
	srv := &http.Server{Addr: addr, Handler: mux}
	go func() {
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	log.Printf("controller listening on %s", addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Print(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.Stop(ctx); err != nil {
		log.Printf("stop: %v", err)
	}
}
