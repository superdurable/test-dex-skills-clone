// Package study defines the StudyFlow: one survey study over 2 to 500 panels. It starts
// fieldwork on every panel, follows each fieldwork until it ends, closes according to the
// study kind, and keeps the report researchers read.
package study

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"fieldwork/internal/fieldwork"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	MinPanels = 2
	MaxPanels = 500

	phaseRunning = "running"
	phaseClosing = "closing" // quick study: threshold reached, remaining fieldwork being stopped
	phaseClosed  = "closed"

	concurrency = 16
)

// Input is the start input of a study.
type Input struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

// Validate checks the business rules on a study request.
func (in Input) Validate() error {
	if in.StudyNumber == "" {
		return errors.New("studyNumber is required")
	}
	if in.Questionnaire == "" {
		return errors.New("questionnaire is required")
	}
	if in.Kind != KindFull && in.Kind != KindQuick {
		return errors.New(`kind must be "full" or "quick"`)
	}
	if len(in.Panels) < MinPanels || len(in.Panels) > MaxPanels {
		return fmt.Errorf("a study needs %d to %d panels, got %d", MinPanels, MaxPanels, len(in.Panels))
	}
	seen := map[string]bool{}
	for _, p := range in.Panels {
		if p == "" {
			return errors.New("panel ids must not be empty")
		}
		if seen[p] {
			return fmt.Errorf("panel %q is listed twice", p)
		}
		seen[p] = true
	}
	return nil
}

// FlowID is the Flow ID of a study.
func FlowID(studyNumber string) string { return "study-" + studyNumber }

// FieldworkNumber is the fieldwork number of one panel of a study.
func FieldworkNumber(studyNumber, panelID string) string {
	return "FW-" + studyNumber + "-" + panelID
}

// PanelRecord is the study's working record for one panel.
type PanelRecord struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Admitted        bool   `json:"admitted"`
	NotAdmitted     string `json:"notAdmittedReason,omitempty"`
	RunID           string `json:"runId,omitempty"`
	Ended           bool   `json:"ended"`
	Status          string `json:"status,omitempty"` // completed, failed, stopped
	ResponseCount   int    `json:"responseCount"`
	Detail          string `json:"detail,omitempty"`
	StopRequested   bool   `json:"stopRequested"`
}

// State is the study's durable working state.
type State struct {
	Input     Input         `json:"input"`
	Phase     string        `json:"phase"`
	Threshold int           `json:"threshold"` // fieldwork that must end before a quick study closes
	Panels    []PanelRecord `json:"panels"`
}

// PanelResult is one ended fieldwork in the report.
type PanelResult struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Status          string `json:"status"` // completed, failed, stopped
	ResponseCount   *int   `json:"responseCount,omitempty"`
	Detail          string `json:"detail,omitempty"`
}

// NotAdmittedPanel is a panel whose fieldwork number was already running for another request.
type NotAdmittedPanel struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Reason          string `json:"reason"`
}

// Report is what researchers read. For a full study Ended lists every admitted panel; for a
// quick study it lists the panels that ended and StoppedFieldwork lists the fieldwork numbers
// the study stopped.
type Report struct {
	StudyNumber      string             `json:"studyNumber"`
	Kind             string             `json:"kind"`
	Ended            []PanelResult      `json:"ended"`
	StoppedFieldwork []string           `json:"stoppedFieldwork"`
	NotAdmitted      []NotAdmittedPanel `json:"notAdmitted"`
}

var (
	StateAttr  = dex.DefineAttribute[State]("study-state")
	ReportAttr = dex.DefineAttribute[Report]("study-report")
)

// Overview is what GetStudy returns.
type Overview struct {
	Phase           string  `json:"phase"`
	TotalPanels     int     `json:"totalPanels"`
	AdmittedPanels  int     `json:"admittedPanels"`
	EndedPanels     int     `json:"endedPanels"`
	CloseThreshold  int     `json:"closeThreshold"`
	Report          *Report `json:"report,omitempty"`
	StudyInputKind  string  `json:"kind"`
	StudyQuestion   string  `json:"questionnaire"`
	StudyNumberCopy string  `json:"studyNumber"`
}

// StudyFlow is the study.
type StudyFlow struct {
	dex.FlowDefaults
	client       func() *dex.Client
	fieldwork    *fieldwork.FieldworkFlow
	pollInterval time.Duration
}

func NewFlow(client func() *dex.Client, fw *fieldwork.FieldworkFlow, pollInterval time.Duration) *StudyFlow {
	if pollInterval < time.Second {
		pollInterval = time.Second
	}
	return &StudyFlow{client: client, fieldwork: fw, pollInterval: pollInterval}
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(admitPanels{flow: f}),
		dex.DefineStep(followFieldwork{flow: f}),
		dex.DefineStep(stopRemainingFieldwork{flow: f}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{StateAttr, ReportAttr}}
}

func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.GetStudy, nil)}
}

// GetStudy is a read-only RPC; it also works on a closed study the Server still retains.
func (*StudyFlow) GetStudy(ctx dex.Context, _ dex.None) (*dex.RPCResult[Overview], error) {
	state, err := StateAttr.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return &dex.RPCResult[Overview]{Output: Overview{Phase: "starting"}}, nil
	}
	if err != nil {
		return nil, err
	}
	out := overview(state)
	report, err := ReportAttr.Get(ctx)
	if err == nil {
		out.Report = &report
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	return &dex.RPCResult[Overview]{Output: out}, nil
}

func overview(state State) Overview {
	o := Overview{
		Phase: state.Phase, TotalPanels: len(state.Panels), CloseThreshold: state.Threshold,
		StudyInputKind: state.Input.Kind, StudyQuestion: state.Input.Questionnaire, StudyNumberCopy: state.Input.StudyNumber,
	}
	for _, p := range state.Panels {
		if p.Admitted {
			o.AdmittedPanels++
			if p.Ended {
				o.EndedPanels++
			}
		}
	}
	return o
}

func threshold(in Input) int {
	if in.Kind == KindQuick {
		return (len(in.Panels) + 1) / 2
	}
	return 0
}

// forEach runs fn over the indexes in batches of `concurrency`, recording a heartbeat between
// batches, and returns the first error after the batch finishes.
func forEach(ctx dex.Context, n int, fn func(i int) error) error {
	for start := 0; start < n; start += concurrency {
		end := min(start+concurrency, n)
		var wg sync.WaitGroup
		errs := make([]error, end-start)
		for i := start; i < end; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				errs[i-start] = fn(i)
			}()
		}
		wg.Wait()
		for _, err := range errs {
			if err != nil {
				return err
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := ctx.RecordHeartbeat(start); err != nil {
			return err
		}
	}
	return nil
}

func longStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Minute,
		HeartbeatTimeout:     10 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, MaximumInterval: time.Minute},
	}
}

// --- Step: admit panels ---

// dex:group group-id:"study" group-label:"Study"
// dex:explanation text:"Tries to start fieldwork on every panel and records which panels were admitted."
type admitPanels struct {
	dex.StepDefaultsNoWaitFor[Input]
	flow *StudyFlow
}

func (admitPanels) GetStepOptions() *dex.StepOptions { return longStepOptions() }

func (s admitPanels) Execute(ctx dex.Context, in Input) (*dex.StepDecision, error) {
	if err := in.Validate(); err != nil {
		return dex.ForceFail(err.Error()), nil
	}
	state := State{Input: in, Phase: phaseRunning, Threshold: threshold(in), Panels: make([]PanelRecord, len(in.Panels))}
	err := forEach(ctx, len(in.Panels), func(i int) error {
		rec, err := s.flow.admit(ctx, in, in.Panels[i])
		state.Panels[i] = rec
		return err
	})
	if err != nil {
		return nil, err
	}
	if err := StateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(followFieldwork{flow: s.flow}, followInput{}), nil
}

// admit starts the fieldwork of one panel, or finds it already running for the same
// request, or decides it is not admitted because it runs for a different request.
func (f *StudyFlow) admit(ctx context.Context, in Input, panelID string) (PanelRecord, error) {
	number := FieldworkNumber(in.StudyNumber, panelID)
	rec := PanelRecord{PanelID: panelID, FieldworkNumber: number}
	request := fieldwork.Request{FieldworkNumber: number, PanelID: panelID, Questionnaire: in.Questionnaire}
	client := f.client()
	// The Request ID is bound to the complete logical request, so a retried start repeats it.
	requestID := fmt.Sprintf("study-start/%s/%s/%s", in.StudyNumber, number, in.Questionnaire)

	for attempt := 0; attempt < 5; attempt++ {
		options, err := fieldwork.StartOptions(requestID, request)
		if err != nil {
			return rec, err
		}
		runID, err := client.StartFlow(ctx, f.fieldwork, number, request, options)
		var already *dex.FlowAlreadyStartedError
		if err == nil {
			rec.Admitted, rec.RunID = true, runID
			return rec, nil
		}
		if !errors.As(err, &already) {
			return rec, err
		}
		// Another request owns the latest run. Claim it only if it is running for the same details.
		before, err := client.DescribeFlow(ctx, number)
		if err != nil {
			return rec, err
		}
		if before.Status != dex.FlowRunning {
			continue // it closed meanwhile; a start is allowed now
		}
		var existing fieldwork.Request
		if _, err := client.GetAttributes(ctx, number, dex.ReadAttribute(fieldwork.RequestAttr, &existing)); err != nil {
			return rec, err
		}
		after, err := client.DescribeFlow(ctx, number)
		if err != nil {
			return rec, err
		}
		if after.RunID != before.RunID || after.Status != dex.FlowRunning {
			continue // the run changed under us; look again
		}
		if existing == request {
			rec.Admitted, rec.RunID = true, before.RunID
			return rec, nil
		}
		rec.NotAdmitted = fmt.Sprintf("fieldwork %s is already running for a different request (panel %q, questionnaire %q)",
			number, existing.PanelID, existing.Questionnaire)
		return rec, nil
	}
	return rec, fmt.Errorf("fieldwork %s keeps changing state; could not decide admission", number)
}

// --- Step: follow fieldwork ---

type followInput struct {
	Polls int `json:"polls"`
}

// dex:group group-id:"study" group-label:"Study"
// dex:explanation text:"Reads the status of each running fieldwork, and closes the study when its kind says so."
type followFieldwork struct {
	dex.StepDefaults
	flow *StudyFlow
}

func (followFieldwork) GetStepOptions() *dex.StepOptions { return longStepOptions() }

func (s followFieldwork) WaitFor(_ dex.Context, in followInput) (*dex.Wait, error) {
	if in.Polls == 0 {
		return dex.SkipWaitImmediately(), nil
	}
	interval := s.flow.pollInterval * time.Duration(1+in.Polls/20)
	if interval > 5*time.Minute {
		interval = 5 * time.Minute
	}
	return dex.Until(dex.Timer(interval)), nil
}

func (s followFieldwork) Execute(ctx dex.Context, in followInput) (*dex.StepDecision, error) {
	state, err := StateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	var running []int
	for i, p := range state.Panels {
		if p.Admitted && !p.Ended {
			running = append(running, i)
		}
	}
	err = forEach(ctx, len(running), func(k int) error {
		i := running[k]
		return s.flow.resolve(ctx, &state.Panels[i])
	})
	if err != nil {
		return nil, err
	}

	admitted, ended := 0, 0
	for _, p := range state.Panels {
		if p.Admitted {
			admitted++
			if p.Ended {
				ended++
			}
		}
	}
	allEnded := ended == admitted
	reached := allEnded
	if state.Input.Kind == KindQuick && state.Phase == phaseRunning && ended >= min(state.Threshold, admitted) {
		reached = true
	}
	switch {
	case allEnded:
		return s.close(ctx, state)
	case reached: // quick study, threshold reached, fieldwork still going
		state.Phase = phaseClosing
		if err := StateAttr.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(stopRemainingFieldwork{flow: s.flow}, followInput{Polls: in.Polls + 1}), nil
	case state.Phase == phaseClosing: // some stops are not yet visible: ask again
		if err := StateAttr.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(stopRemainingFieldwork{flow: s.flow}, followInput{Polls: in.Polls + 1}), nil
	}
	if err := StateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(followFieldwork{flow: s.flow}, followInput{Polls: in.Polls + 1}), nil
}

func (followFieldwork) close(ctx dex.Context, state State) (*dex.StepDecision, error) {
	report := buildReport(state)
	state.Phase = phaseClosed
	if err := StateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	if err := ReportAttr.Set(ctx, report); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(report), nil
}

func buildReport(state State) Report {
	report := Report{
		StudyNumber: state.Input.StudyNumber, Kind: state.Input.Kind,
		Ended: []PanelResult{}, StoppedFieldwork: []string{}, NotAdmitted: []NotAdmittedPanel{},
	}
	for _, p := range state.Panels {
		switch {
		case !p.Admitted:
			report.NotAdmitted = append(report.NotAdmitted, NotAdmittedPanel{PanelID: p.PanelID, FieldworkNumber: p.FieldworkNumber, Reason: p.NotAdmitted})
		case p.StopRequested && p.Status == fieldwork.StatusStopped:
			report.StoppedFieldwork = append(report.StoppedFieldwork, p.FieldworkNumber)
		default:
			result := PanelResult{PanelID: p.PanelID, FieldworkNumber: p.FieldworkNumber, Status: p.Status, Detail: p.Detail}
			if p.Status == fieldwork.StatusCompleted {
				count := p.ResponseCount
				result.ResponseCount = &count
			}
			report.Ended = append(report.Ended, result)
		}
	}
	return report
}

// resolve reads whether one admitted fieldwork has ended, by its claimed run.
func (f *StudyFlow) resolve(ctx context.Context, rec *PanelRecord) error {
	client := f.client()
	info, err := client.DescribeFlow(ctx, rec.FieldworkNumber)
	if err != nil {
		var nf *dex.FlowNotFoundError
		var nfa *dex.FlowNotActiveOrNotFoundError
		if errors.As(err, &nf) || errors.As(err, &nfa) {
			return markEnded(rec, fieldwork.StatusFailed, 0, "fieldwork run no longer exists")
		}
		return err
	}
	if info.RunID == rec.RunID && info.Status == dex.FlowRunning {
		return nil
	}
	if info.RunID != rec.RunID {
		// A newer run of this fieldwork number replaced the one we claimed; its outcome is not readable.
		return markEnded(rec, fieldwork.StatusFailed, 0, "fieldwork run was replaced by a newer run")
	}
	var outcome fieldwork.Outcome
	res, err := client.GetAttributes(ctx, rec.FieldworkNumber, dex.ReadAttribute(fieldwork.OutcomeAttr, &outcome))
	if err != nil {
		return err
	}
	if !res.IsSet(fieldwork.OutcomeAttr) || outcome.RunID != rec.RunID {
		return markEnded(rec, fieldwork.StatusFailed, 0, "fieldwork run closed ("+info.Status.String()+") without a result")
	}
	switch outcome.Status {
	case fieldwork.StatusCompleted:
		return markEnded(rec, fieldwork.StatusCompleted, outcome.ResponseCount, "")
	case fieldwork.StatusStopped:
		return markEnded(rec, fieldwork.StatusStopped, 0, outcome.Detail)
	case fieldwork.StatusTimedOut:
		return markEnded(rec, fieldwork.StatusFailed, 0, "fieldwork timed out after 30 days")
	default:
		return markEnded(rec, fieldwork.StatusFailed, 0, outcome.Detail)
	}
}

func markEnded(rec *PanelRecord, status string, count int, detail string) error {
	rec.Ended, rec.Status, rec.ResponseCount, rec.Detail = true, status, count, detail
	return nil
}

// --- Step: stop remaining fieldwork ---

// dex:group group-id:"study" group-label:"Study"
// dex:explanation text:"Stops every admitted fieldwork that is still going, so that it stops paying respondents."
type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[followInput]
	flow *StudyFlow
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions { return longStepOptions() }

func (s stopRemainingFieldwork) Execute(ctx dex.Context, in followInput) (*dex.StepDecision, error) {
	state, err := StateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	var running []int
	for i, p := range state.Panels {
		if p.Admitted && !p.Ended {
			running = append(running, i)
		}
	}
	err = forEach(ctx, len(running), func(k int) error {
		rec := &state.Panels[running[k]]
		var result fieldwork.StopResult
		err := s.flow.client().InvokeRPC(ctx, rec.FieldworkNumber, s.flow.fieldwork.StopFieldwork,
			fieldwork.StopInput{Reason: "study " + state.Input.StudyNumber + " closed"}, &result)
		if err != nil && !fieldwork.IsGone(err) {
			return err
		}
		rec.StopRequested = true
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := StateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(followFieldwork{flow: s.flow}, followInput{Polls: max(in.Polls, 1)}), nil
}
