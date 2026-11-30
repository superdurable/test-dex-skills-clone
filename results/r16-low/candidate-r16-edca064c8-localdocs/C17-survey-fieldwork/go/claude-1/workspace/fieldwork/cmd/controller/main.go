// Command controller runs the Dex Worker for the survey fieldwork application and a minimal
// HTTP controller that starts studies and fieldwork, triggers every user action, and reads state.
//
//	POST /studies                         start a study
//	GET  /studies/{number}                study status, progress and (once closed) report
//	GET  /studies/{number}/report         the report of a closed study (404 until closed)
//	POST /fieldwork                       start fieldwork directly
//	GET  /fieldwork/{number}              look up fieldwork
//	POST /fieldwork/{number}/stop         stop fieldwork
//	POST /fieldwork/{number}/retry        start ended fieldwork again with the same details
//	GET  /healthz
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"fieldwork/internal/app"
	"fieldwork/internal/fieldwork"
	"fieldwork/internal/study"

	"github.com/superdurable/dex/sdk-go/dex"
)

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envSeconds(key string, def int) time.Duration {
	n, err := strconv.Atoi(env(key, ""))
	if err != nil || n <= 0 {
		n = def
	}
	return time.Duration(n) * time.Second
}

type server struct{ app *app.Application }

func main() {
	panelURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if panelURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is required")
	}
	cacheDir, err := os.MkdirTemp("", "fieldwork-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	application, err := app.Start(app.Config{
		DexAddress:      env("DEX_FLOW_SERVICE_ADDRESS", "localhost:8801"),
		PanelServiceURL: panelURL,
		CacheDir:        cacheDir,
		FieldworkPoll:   envSeconds("FIELDWORK_POLL_SECONDS", 10),
		StudyPoll:       envSeconds("STUDY_POLL_SECONDS", 10),
	})
	if err != nil {
		log.Fatal(err)
	}
	s := &server{app: application}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, map[string]string{"status": "ok"}) })
	mux.HandleFunc("POST /studies", s.startStudy)
	mux.HandleFunc("GET /studies/{number}", s.getStudy)
	mux.HandleFunc("GET /studies/{number}/report", s.getReport)
	mux.HandleFunc("POST /fieldwork", s.startFieldwork)
	mux.HandleFunc("GET /fieldwork/{number}", s.getFieldwork)
	mux.HandleFunc("POST /fieldwork/{number}/stop", s.stopFieldwork)
	mux.HandleFunc("POST /fieldwork/{number}/retry", s.retryFieldwork)

	httpServer := &http.Server{Addr: env("LISTEN_ADDR", "127.0.0.1:8090"), Handler: mux}
	go func() {
		log.Printf("controller listening on %s", httpServer.Addr)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	}()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	<-sig
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(ctx)
	if err := application.Stop(ctx); err != nil {
		log.Printf("stop: %v", err)
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, code int, err error) {
	writeJSON(w, code, map[string]string{"error": err.Error()})
}

func isMissing(err error) bool {
	var a *dex.FlowNotFoundError
	var b *dex.FlowNotActiveOrNotFoundError
	return errors.As(err, &a) || errors.As(err, &b)
}

func randomID() string {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func (s *server) startStudy(w http.ResponseWriter, r *http.Request) {
	var in study.Input
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		fail(w, 400, err)
		return
	}
	if err := in.Validate(); err != nil {
		fail(w, 400, err)
		return
	}
	raw, _ := json.Marshal(in)
	sum := sha256.Sum256(raw)
	requestID := "study-start/" + hex.EncodeToString(sum[:])
	// No Flow timeout: a study ends when its fieldwork ends, and every fieldwork ends within 30 days.
	runID, err := s.app.Client.StartFlow(r.Context(), s.app.Study, study.FlowID(in.StudyNumber), in, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, fmt.Errorf("study %s already exists with different details", in.StudyNumber))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	writeJSON(w, 202, map[string]string{"studyNumber": in.StudyNumber, "flowId": study.FlowID(in.StudyNumber), "runId": runID})
}

func (s *server) getStudy(w http.ResponseWriter, r *http.Request) {
	flowID := study.FlowID(r.PathValue("number"))
	info, err := s.app.Client.DescribeFlow(r.Context(), flowID)
	if err != nil {
		if isMissing(err) {
			fail(w, 404, errors.New("no such study"))
			return
		}
		fail(w, 502, err)
		return
	}
	var state study.State
	var report study.Report
	res, err := s.app.Client.GetAttributes(r.Context(), flowID,
		dex.ReadAttribute(study.StateAttr, &state), dex.ReadAttribute(study.ReportAttr, &report))
	if err != nil {
		fail(w, 502, err)
		return
	}
	out := map[string]any{"studyNumber": r.PathValue("number"), "flowStatus": info.Status.String(), "phase": "starting"}
	if res.IsSet(study.StateAttr) {
		out["phase"] = state.Phase
		out["kind"] = state.Input.Kind
		out["closeThreshold"] = state.Threshold
		panels := make([]study.PanelRecord, len(state.Panels))
		copy(panels, state.Panels)
		out["panels"] = panels
	}
	if res.IsSet(study.ReportAttr) {
		out["report"] = report
	}
	writeJSON(w, 200, out)
}

func (s *server) getReport(w http.ResponseWriter, r *http.Request) {
	var report study.Report
	res, err := s.app.Client.GetAttributes(r.Context(), study.FlowID(r.PathValue("number")), dex.ReadAttribute(study.ReportAttr, &report))
	if err != nil {
		if isMissing(err) {
			fail(w, 404, errors.New("no such study"))
			return
		}
		fail(w, 502, err)
		return
	}
	if !res.IsSet(study.ReportAttr) {
		fail(w, 404, errors.New("the study has not closed yet"))
		return
	}
	writeJSON(w, 200, report)
}

type startFieldworkRequest struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
	RequestID       string `json:"requestId"`
}

func (s *server) startFieldwork(w http.ResponseWriter, r *http.Request) {
	var in startFieldworkRequest
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		fail(w, 400, err)
		return
	}
	if in.FieldworkNumber == "" || in.PanelID == "" || in.Questionnaire == "" {
		fail(w, 400, errors.New("fieldworkNumber, panelId and questionnaire are required"))
		return
	}
	s.start(w, r, fieldwork.Request{FieldworkNumber: in.FieldworkNumber, PanelID: in.PanelID, Questionnaire: in.Questionnaire}, in.RequestID)
}

func (s *server) start(w http.ResponseWriter, r *http.Request, request fieldwork.Request, requestID string) {
	if requestID == "" {
		requestID = randomID()
	}
	options, err := fieldwork.StartOptions(requestID, request)
	if err != nil {
		fail(w, 500, err)
		return
	}
	runID, err := s.app.Client.StartFlow(r.Context(), s.app.Fieldwork, request.FieldworkNumber, request, options)
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, fmt.Errorf("fieldwork %s is already running", request.FieldworkNumber))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	writeJSON(w, 202, map[string]string{"fieldworkNumber": request.FieldworkNumber, "runId": runID})
}

func (s *server) getFieldwork(w http.ResponseWriter, r *http.Request) {
	var snap fieldwork.Snapshot
	err := s.app.Client.InvokeRPC(r.Context(), r.PathValue("number"), s.app.Fieldwork.GetFieldwork, nil, &snap)
	if err != nil {
		if isMissing(err) {
			fail(w, 404, errors.New("no such fieldwork"))
			return
		}
		fail(w, 502, err)
		return
	}
	writeJSON(w, 200, snap)
}

func (s *server) stopFieldwork(w http.ResponseWriter, r *http.Request) {
	var result fieldwork.StopResult
	err := s.app.Client.InvokeRPC(r.Context(), r.PathValue("number"), s.app.Fieldwork.StopFieldwork,
		fieldwork.StopInput{Reason: "stopped by the fieldwork team"}, &result)
	switch {
	case err == nil:
		writeJSON(w, 200, result)
	case fieldwork.IsGone(err):
		// No running fieldwork: it has already ended (or never existed); nothing changes.
		writeJSON(w, 200, fieldwork.StopResult{AlreadyEnded: true})
	default:
		fail(w, 502, err)
	}
}

func (s *server) retryFieldwork(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	var request fieldwork.Request
	res, err := s.app.Client.GetAttributes(r.Context(), number, dex.ReadAttribute(fieldwork.RequestAttr, &request))
	if err != nil {
		if isMissing(err) {
			fail(w, 404, errors.New("no such fieldwork"))
			return
		}
		fail(w, 502, err)
		return
	}
	if !res.IsSet(fieldwork.RequestAttr) {
		fail(w, 404, errors.New("no such fieldwork"))
		return
	}
	s.start(w, r, request, "")
}
