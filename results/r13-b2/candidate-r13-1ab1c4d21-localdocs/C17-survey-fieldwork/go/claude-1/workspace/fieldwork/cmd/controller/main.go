// Command controller runs the Dex Worker and a minimal JSON HTTP controller:
// it starts studies and fieldwork, triggers stop/retry, and reads state.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"fieldwork/studies"

	"github.com/superdurable/dex/sdk-go/dex"
)

type server struct{ app *studies.Application }

func main() {
	env := func(k, d string) string {
		if v := os.Getenv(k); v != "" {
			return v
		}
		return d
	}
	panelURL := os.Getenv("DEX_TEST_SERVICES_URL")
	if panelURL == "" {
		log.Fatal("DEX_TEST_SERVICES_URL is not set")
	}
	cacheDir, err := os.MkdirTemp("", "fieldwork-cache-")
	if err != nil {
		log.Fatal(err)
	}
	defer os.RemoveAll(cacheDir)
	app, err := studies.StartApplication(env("DEX_ADDRESS", "127.0.0.1:8801"), cacheDir, panelURL)
	if err != nil {
		log.Fatal(err)
	}
	s := &server{app: app}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /studies", s.startStudy)
	mux.HandleFunc("GET /studies/{number}", s.getStudy)
	mux.HandleFunc("GET /studies/{number}/report", s.getReport)
	mux.HandleFunc("POST /fieldwork", s.startFieldwork)
	mux.HandleFunc("GET /fieldwork/{number}", s.getFieldwork)
	mux.HandleFunc("POST /fieldwork/{number}/retry", s.retryFieldwork)
	mux.HandleFunc("POST /fieldwork/{number}/stop", s.stopFieldwork)
	srv := &http.Server{Addr: env("LISTEN_ADDR", "127.0.0.1:8080"), Handler: mux}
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

func fail(w http.ResponseWriter, code int, err error) {
	reply(w, code, map[string]string{"error": err.Error()})
}

func isNotFound(err error) bool {
	var a *dex.FlowNotActiveOrNotFoundError
	var b *dex.FlowNotFoundError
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
	in := studies.StudyInput{StudyNumber: req.StudyNumber, Questionnaire: req.Questionnaire, Kind: req.Kind, Panels: req.Panels}
	if in.StudyNumber == "" || in.Questionnaire == "" || (in.Kind != studies.KindFull && in.Kind != studies.KindQuick) {
		fail(w, 400, errors.New("study_number, questionnaire and kind (full|quick) are required"))
		return
	}
	if n := len(in.Panels); n < 2 || n > 500 {
		fail(w, 400, errors.New("a study needs 2 to 500 panels"))
		return
	}
	seen := map[string]bool{}
	for _, p := range in.Panels {
		if p == "" || seen[p] || strings.ContainsAny(p, "/ ") {
			fail(w, 400, errors.New("panels must be unique, non-empty, without '/' or spaces"))
			return
		}
		seen[p] = true
	}
	in.Polls, in.Remaining = 0, nil
	// A repeated start of the same study number returns the existing study.
	reqID := "study-start/" + in.StudyNumber
	runID, err := s.app.Client.StartFlow(r.Context(), s.app.Study, studies.StudyFlowID(in.StudyNumber), in,
		dex.StartFlowOptions{RequestID: &reqID, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, errors.New("study number already used"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 202, map[string]string{"study_number": in.StudyNumber, "flow_id": studies.StudyFlowID(in.StudyNumber), "run_id": runID})
}

func (s *server) readStudy(r *http.Request) (*studies.StudyView, error) {
	var v studies.StudyView
	err := s.app.Client.InvokeRPC(r.Context(), studies.StudyFlowID(r.PathValue("number")), s.app.Study.GetStudy, nil, &v)
	if err != nil {
		return nil, err
	}
	return &v, nil
}

func (s *server) getStudy(w http.ResponseWriter, r *http.Request) {
	v, err := s.readStudy(r)
	if isNotFound(err) {
		fail(w, 404, errors.New("no such study"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 200, v)
}

func (s *server) getReport(w http.ResponseWriter, r *http.Request) {
	v, err := s.readStudy(r)
	if isNotFound(err) {
		fail(w, 404, errors.New("no such study"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	if v.Report == nil {
		reply(w, 202, map[string]string{"state": v.State, "error": "study has not closed yet"})
		return
	}
	reply(w, 200, v.Report)
}

type fieldworkReq struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id"`
	Questionnaire   string `json:"questionnaire"`
}

func (s *server) startFieldwork(w http.ResponseWriter, r *http.Request) {
	var in fieldworkReq
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.FieldworkNumber == "" || in.PanelID == "" || in.Questionnaire == "" {
		fail(w, 400, errors.New("fieldwork_number, panel_id and questionnaire are required"))
		return
	}
	s.start(w, r, studies.FieldworkInput{FieldworkNumber: in.FieldworkNumber, PanelID: in.PanelID, Questionnaire: in.Questionnaire})
}

func (s *server) start(w http.ResponseWriter, r *http.Request, in studies.FieldworkInput) {
	// No fixed request ID: a start while it runs is rejected as already running; after it ended it starts a new run.
	runID, err := s.app.Client.StartFlow(r.Context(), s.app.Fieldwork, in.FieldworkNumber, in, studies.FieldworkStartOptions(""))
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		fail(w, 409, errors.New("fieldwork is already running"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 202, map[string]string{"fieldwork_number": in.FieldworkNumber, "run_id": runID, "status": "running"})
}

type fieldworkView struct {
	FieldworkNumber string `json:"fieldwork_number"`
	PanelID         string `json:"panel_id"`
	Status          string `json:"status"`
	ResponseCount   int    `json:"response_count,omitempty"`
	Reason          string `json:"reason,omitempty"`
	FlowStatus      string `json:"flow_status"`
}

func (s *server) read(ctx context.Context, number string) (*fieldworkView, *studies.FieldworkInput, error) {
	var info studies.FieldworkInput
	var res studies.FieldworkResult
	r, err := s.app.Client.GetAttributes(ctx, number,
		dex.ReadAttribute(studies.FieldworkInfoAttr, &info), dex.ReadAttribute(studies.FieldworkResultAttr, &res))
	if err != nil {
		return nil, nil, err
	}
	d, err := s.app.Client.DescribeFlow(ctx, number)
	if err != nil {
		return nil, nil, err
	}
	v := &fieldworkView{FieldworkNumber: number, PanelID: info.PanelID, Status: "running", FlowStatus: d.Status.String()}
	if r.IsSet(studies.FieldworkResultAttr) {
		v.Status, v.ResponseCount, v.Reason = res.Status, res.ResponseCount, res.Reason
	}
	return v, &info, nil
}

func (s *server) getFieldwork(w http.ResponseWriter, r *http.Request) {
	v, _, err := s.read(r.Context(), r.PathValue("number"))
	if isNotFound(err) {
		fail(w, 404, errors.New("no such fieldwork"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	reply(w, 200, v)
}

func (s *server) retryFieldwork(w http.ResponseWriter, r *http.Request) {
	_, info, err := s.read(r.Context(), r.PathValue("number"))
	if isNotFound(err) {
		fail(w, 404, errors.New("no such fieldwork"))
		return
	}
	if err != nil {
		fail(w, 502, err)
		return
	}
	in := *info
	in.Polls = 0
	s.start(w, r, in)
}

func (s *server) stopFieldwork(w http.ResponseWriter, r *http.Request) {
	number := r.PathValue("number")
	err := s.app.Client.InvokeRPC(r.Context(), number, s.app.Fieldwork.RequestStop, studies.StopRequest{RequestedBy: "controller"}, nil)
	if err != nil && !isNotFound(err) {
		fail(w, 502, err)
		return
	}
	if err != nil {
		// No running Flow: stop at the panel service directly. This also covers a stop
		// that arrives before the start; stopping ended fieldwork changes nothing.
		st, perr := s.app.Panel().Stop(r.Context(), number)
		if perr != nil {
			fail(w, 502, perr)
			return
		}
		reply(w, 200, st)
		return
	}
	reply(w, 202, map[string]string{"fieldwork_number": number, "stop": "requested"})
}
