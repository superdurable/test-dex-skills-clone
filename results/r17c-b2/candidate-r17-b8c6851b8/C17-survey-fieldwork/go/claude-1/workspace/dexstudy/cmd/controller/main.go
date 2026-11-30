// Controller: runs the Dex worker and a small JSON HTTP API that starts studies and fieldwork,
// triggers every user action and reads state.
//
//	POST /studies                      {study_number, questionnaire, kind, panels[]}
//	GET  /studies/{n}                  state + report
//	GET  /studies/{n}/report           report
//	POST /fieldwork                    {fieldwork_number, panel_id, questionnaire}   start directly
//	GET  /fieldwork/{n}                status
//	POST /fieldwork/{n}/stop           stop
//	POST /fieldwork/{n}/retry          start again after it ended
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

	"dexstudy/flows"
	"dexstudy/panel"

	"github.com/superdurable/dex/sdk-go/dex"
)

type server struct{ app *flows.App }

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func main() {
	panelURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if panelURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	cacheDir, err := os.MkdirTemp("", "dexstudy-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	app, err := flows.Start(env("DEX_ADDRESS", "localhost:7233"), cacheDir, panel.New(panelURL))
	if err != nil {
		log.Fatal(err)
	}
	s := &server{app: app}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /studies", s.startStudy)
	mux.HandleFunc("GET /studies/{n}", s.getStudy)
	mux.HandleFunc("GET /studies/{n}/report", s.getStudy)
	mux.HandleFunc("POST /fieldwork", s.startFieldwork)
	mux.HandleFunc("GET /fieldwork/{n}", s.getFieldwork)
	mux.HandleFunc("POST /fieldwork/{n}/stop", s.stopFieldwork)
	mux.HandleFunc("POST /fieldwork/{n}/retry", s.retryFieldwork)
	srv := &http.Server{Addr: env("LISTEN_ADDR", ":8080"), Handler: mux}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	log.Printf("controller listening on %s", srv.Addr)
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

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, err error) { reply(w, code, map[string]string{"error": err.Error()}) }

func isMissing(err error) bool {
	var a *dex.FlowNotFoundError
	var b *dex.FlowNotActiveOrNotFoundError
	return errors.As(err, &a) || errors.As(err, &b)
}

func (s *server) startStudy(w http.ResponseWriter, r *http.Request) {
	var req struct {
		StudyNumber   string   `json:"study_number"`
		Questionnaire string   `json:"questionnaire"`
		Kind          string   `json:"kind"`
		Panels        []string `json:"panels"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		fail(w, 400, err)
		return
	}
	if req.StudyNumber == "" || req.Questionnaire == "" {
		fail(w, 400, errors.New("study_number and questionnaire are required"))
		return
	}
	if req.Kind != flows.KindFull && req.Kind != flows.KindQuick {
		fail(w, 400, errors.New("kind must be full or quick"))
		return
	}
	seen := map[string]bool{}
	for _, p := range req.Panels {
		if p == "" || seen[p] {
			fail(w, 400, errors.New("panels must be non-empty and unique"))
			return
		}
		seen[p] = true
	}
	if len(req.Panels) < 2 || len(req.Panels) > 500 {
		fail(w, 400, errors.New("a study needs 2 to 500 panels"))
		return
	}
	in := flows.StudyInput{StudyNumber: req.StudyNumber, Questionnaire: req.Questionnaire, Kind: req.Kind, Panels: req.Panels}
	rid := "study-start:" + req.StudyNumber
	runID, err := s.app.Client.StartFlow(r.Context(), s.app.Study, flows.StudyFlowID(req.StudyNumber), in, dex.StartFlowOptions{
		RequestID: &rid, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow,
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, errors.New("study number already exists"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 202, map[string]string{"study_number": req.StudyNumber, "run_id": runID})
}

func (s *server) getStudy(w http.ResponseWriter, r *http.Request) {
	id := flows.StudyFlowID(r.PathValue("n"))
	var in flows.StudyInput
	var status string
	var panels []flows.PanelState
	res, err := s.app.Client.GetAttributes(r.Context(), id,
		dex.ReadAttribute(flows.StudyInputAttr, &in), dex.ReadAttribute(flows.StudyStatusAttr, &status), dex.ReadAttribute(flows.PanelsAttr, &panels))
	if isMissing(err) {
		fail(w, 404, errors.New("no such study"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	info, _ := s.app.Client.DescribeFlow(r.Context(), id)
	if !res.IsSet(flows.StudyInputAttr) {
		reply(w, 200, map[string]any{"study_number": r.PathValue("n"), "flow_status": info.Status.String(), "status": "starting"})
		return
	}
	reply(w, 200, map[string]any{"flow_status": info.Status.String(), "report": flows.BuildReport(in, status, panels), "panels": panels})
}

type fwReq struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id"`
	Questionnaire   string `json:"questionnaire"`
}

func (s *server) beginFieldwork(ctx context.Context, req flows.FieldworkRequest, requestID string) (string, error) {
	timeout := flows.FieldworkMaxDuration
	attr, err := dex.InitialAttribute(flows.FieldworkRequestAttr, req)
	if err != nil {
		return "", err
	}
	return s.app.Client.StartFlow(ctx, s.app.Fieldwork, req.FieldworkNumber, req, dex.StartFlowOptions{
		RequestID: &requestID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy: dex.IDReuseAllowIfNotRunning, Timeout: &timeout, TimeoutPolicy: dex.TimeoutHandler,
		Attributes: []dex.InitialAttributeDef{attr},
	})
}

func (s *server) startFieldwork(w http.ResponseWriter, r *http.Request) {
	var req fwReq
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || req.FieldworkNumber == "" || req.PanelID == "" || req.Questionnaire == "" {
		fail(w, 400, errors.New("fieldwork_number, panel_id and questionnaire are required"))
		return
	}
	// A request id may be supplied by callers that retry; default makes each call a new start.
	rid := r.Header.Get("Idempotency-Key")
	if rid == "" {
		rid = "fieldwork-start:" + time.Now().UTC().Format(time.RFC3339Nano)
	}
	runID, err := s.beginFieldwork(r.Context(), flows.FieldworkRequest{FieldworkNumber: req.FieldworkNumber, PanelID: req.PanelID, Questionnaire: req.Questionnaire}, rid)
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, errors.New("fieldwork is already running"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 202, map[string]string{"fieldwork_number": req.FieldworkNumber, "run_id": runID})
}

func (s *server) fieldwork(ctx context.Context, n string) (map[string]any, error) {
	var req flows.FieldworkRequest
	var out flows.FieldworkOutcome
	res, err := s.app.Client.GetAttributes(ctx, n, dex.ReadAttribute(flows.FieldworkRequestAttr, &req), dex.ReadAttribute(flows.FieldworkOutcomeAttr, &out))
	if err != nil {
		return nil, err
	}
	m := map[string]any{"fieldwork_number": n, "panel_id": req.PanelID, "questionnaire": req.Questionnaire, "status": "running"}
	if res.IsSet(flows.FieldworkOutcomeAttr) {
		m["status"] = out.Status
		if out.Status == flows.OutcomeCompleted {
			m["response_count"] = out.ResponseCount
		}
	}
	return m, nil
}

func (s *server) getFieldwork(w http.ResponseWriter, r *http.Request) {
	m, err := s.fieldwork(r.Context(), r.PathValue("n"))
	if isMissing(err) {
		fail(w, 404, errors.New("no such fieldwork"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 200, m)
}

func (s *server) stopFieldwork(w http.ResponseWriter, r *http.Request) {
	n := r.PathValue("n")
	err := s.app.Client.InvokeRPC(r.Context(), n, s.app.Fieldwork.StopFieldwork, flows.StopRequest{Reason: "stopped by request"}, nil)
	if err != nil && !isMissing(err) {
		fail(w, 502, err)
		return
	}
	// Stopping fieldwork that already ended changes nothing; report its current state.
	m, gerr := s.fieldwork(r.Context(), n)
	if isMissing(gerr) {
		fail(w, 404, errors.New("no such fieldwork"))
		return
	}
	if gerr != nil {
		fail(w, 502, gerr)
		return
	}
	m["stop_requested"] = err == nil
	reply(w, 202, m)
}

func (s *server) retryFieldwork(w http.ResponseWriter, r *http.Request) {
	n := r.PathValue("n")
	var req flows.FieldworkRequest
	if _, err := s.app.Client.GetAttributes(r.Context(), n, dex.ReadAttribute(flows.FieldworkRequestAttr, &req)); err != nil {
		if isMissing(err) {
			fail(w, 404, errors.New("no such fieldwork"))
		} else {
			fail(w, 502, err)
		}
		return
	}
	req.ReportTo = ""
	rid := r.Header.Get("Idempotency-Key")
	if rid == "" {
		rid = "fieldwork-retry:" + n + ":" + time.Now().UTC().Format(time.RFC3339Nano)
	}
	runID, err := s.beginFieldwork(r.Context(), req, rid)
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, errors.New("fieldwork is still running"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 202, map[string]string{"fieldwork_number": n, "run_id": runID})
}
