// Controller: runs the Worker and a small JSON HTTP API.
//
//	POST /rounds              {"roundId":"2026-Q4","adjustments":[{"department":"Marketing","amountUsd":1000}]}
//	GET  /rounds/{id}         live state of every department (+ report when complete)
//	GET  /rounds/{id}/report  the finished report (JSON; ?format=text for plain text), 409 until complete
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"budgetround/budget"

	"github.com/superdurable/dex/sdk-go/dex"
)

func main() {
	dexAddr := flag.String("dex-address", envOr("DEX_ADDRESS", "127.0.0.1:8801"), "Dex server gRPC address")
	listen := flag.String("listen", envOr("CONTROLLER_ADDR", "127.0.0.1:8090"), "controller HTTP listen address")
	cacheDir := flag.String("cache-dir", envOr("CACHE_DIR", ".local/worker-cache"), "blob cache directory")
	flag.Parse()
	servicesURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if servicesURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is required")
	}
	app, err := budget.StartApplication(*dexAddr, *cacheDir, servicesURL)
	if err != nil {
		log.Fatal(err)
	}
	c := &controller{app: app}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /rounds", c.startRound)
	mux.HandleFunc("GET /rounds/{id}", c.getRound)
	mux.HandleFunc("GET /rounds/{id}/report", c.getReport)
	srv := &http.Server{Addr: *listen, Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", *listen)
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
	if err := app.Stop(ctx); err != nil {
		log.Printf("stop: %v", err)
	}
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

type controller struct{ app *budget.Application }

type startRequest struct {
	RoundID     string              `json:"roundId"`
	Adjustments []budget.Adjustment `json:"adjustments"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func (c *controller) startRound(w http.ResponseWriter, r *http.Request) {
	var req startRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, 400, "invalid JSON: "+err.Error())
		return
	}
	if req.RoundID == "" || strings.Contains(req.RoundID, "/") {
		writeErr(w, 400, "roundId is required and must not contain '/'")
		return
	}
	if len(req.Adjustments) == 0 || len(req.Adjustments) > 900 {
		writeErr(w, 400, "between 1 and 900 adjustments are required")
		return
	}
	seen := map[string]bool{}
	for _, a := range req.Adjustments {
		if strings.TrimSpace(a.Department) == "" {
			writeErr(w, 400, "every adjustment needs a department")
			return
		}
		if seen[a.Department] {
			writeErr(w, 400, "duplicate department: "+a.Department)
			return
		}
		seen[a.Department] = true
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	requestID := "start-" + req.RoundID
	_, err := c.app.Client.StartFlow(ctx, c.app.Flow, req.RoundID, budget.RoundInput{Adjustments: req.Adjustments}, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	if err != nil {
		var already *dex.FlowAlreadyStartedError
		if errors.As(err, &already) {
			writeErr(w, 409, "round "+req.RoundID+" already exists")
			return
		}
		writeErr(w, 502, err.Error())
		return
	}
	writeJSON(w, 202, map[string]string{"roundId": req.RoundID, "status": "started"})
}

func (c *controller) state(ctx context.Context, id string) (*budget.RoundState, int, error) {
	var out budget.RoundState
	if err := c.app.Client.InvokeRPC(ctx, id, c.app.Flow.GetRoundState, nil, &out); err != nil {
		var nf *dex.FlowNotActiveOrNotFoundError
		if errors.As(err, &nf) {
			return nil, 404, errors.New("round not found")
		}
		return nil, 502, err
	}
	return &out, 200, nil
}

func (c *controller) getRound(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	st, code, err := c.state(ctx, r.PathValue("id"))
	if err != nil {
		writeErr(w, code, err.Error())
		return
	}
	writeJSON(w, 200, st)
}

func (c *controller) getReport(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	st, code, err := c.state(ctx, r.PathValue("id"))
	if err != nil {
		writeErr(w, code, err.Error())
		return
	}
	if st.Report == nil {
		writeErr(w, 409, "round not complete yet")
		return
	}
	if r.URL.Query().Get("format") == "text" {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte(st.Report.Text))
		return
	}
	writeJSON(w, 200, st.Report)
}
