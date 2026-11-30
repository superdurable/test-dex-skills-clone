package process

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	MinPanels = 2
	MaxPanels = 500

	// StudyTimeout bounds a study: every fieldwork ends within FieldworkLifetime.
	StudyTimeout = FieldworkLifetime + 10*24*time.Hour
)

var idPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type StudyInput struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

// Validate checks the study request.
func (s StudyInput) Validate() error {
	if !idPattern.MatchString(s.StudyNumber) {
		return errors.New("study_number must be 1-64 characters of letters, digits, '.', '_' or '-'")
	}
	if s.Questionnaire == "" {
		return errors.New("questionnaire is required")
	}
	if s.Kind != KindFull && s.Kind != KindQuick {
		return errors.New(`kind must be "full" or "quick"`)
	}
	if len(s.Panels) < MinPanels || len(s.Panels) > MaxPanels {
		return fmt.Errorf("a study needs %d to %d panels", MinPanels, MaxPanels)
	}
	seen := map[string]bool{}
	for _, p := range s.Panels {
		if !idPattern.MatchString(p) {
			return fmt.Errorf("panel id %q must be 1-64 characters of letters, digits, '.', '_' or '-'", p)
		}
		if seen[p] {
			return fmt.Errorf("panel %q is listed twice", p)
		}
		seen[p] = true
	}
	return nil
}

func StudyFlowID(studyNumber string) string      { return "study-" + studyNumber }
func FieldworkNumber(study, panel string) string { return "FW-" + study + "-" + panel }

// PanelRecord is the study's view of one panel's fieldwork.
type PanelRecord struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	RunID           string `json:"runId,omitempty"`
	State           string `json:"state"` // running, completed, failed, stopped
	ResponseCount   int    `json:"responseCount,omitempty"`
	Reason          string `json:"reason,omitempty"`
	// StopOrdered is set when the study stopped this fieldwork (quick study).
	StopOrdered bool `json:"stopOrdered,omitempty"`
}

type ReportPanel struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Outcome         string `json:"outcome"` // completed, failed, stopped
	ResponseCount   *int   `json:"responseCount,omitempty"`
	Reason          string `json:"reason,omitempty"`
}

// StudyReport is the study's result. A full study fills Panels; a quick study
// fills EndedPanels and StoppedFieldworkNumbers.
type StudyReport struct {
	StudyNumber             string        `json:"studyNumber"`
	Kind                    string        `json:"kind"`
	Panels                  []ReportPanel `json:"panels,omitempty"`
	EndedPanels             []ReportPanel `json:"endedPanels,omitempty"`
	StoppedFieldworkNumbers []string      `json:"stoppedFieldworkNumbers,omitempty"`
}

var (
	StudyInputAttr  = dex.DefineAttribute[StudyInput]("study-input")
	StudyStatusAttr = dex.DefineAttribute[string]("study-status") // starting, running, closed, rejected
	PanelsAttr      = dex.DefineAttribute[[]PanelRecord]("study-panels")
	ReportAttr      = dex.DefineAttribute[StudyReport]("study-report")
)

// FieldworkAPI is the part of the application a study uses to run fieldwork.
type FieldworkAPI interface {
	StartFieldwork(ctx context.Context, in FieldworkInput, requestID string) (runID string, err error)
	ReadFieldwork(ctx context.Context, fieldworkNumber, runID string) (FieldworkView, error)
	StopFieldwork(ctx context.Context, fieldworkNumber string) (PanelStatus, error)
}

// FieldworkView is a fieldwork's run status and state.
type FieldworkView struct {
	FieldworkNumber string         `json:"fieldworkNumber"`
	RunID           string         `json:"runId"`
	Open            bool           `json:"open"`
	FlowStatus      string         `json:"flowStatus"`
	State           FieldworkState `json:"state"`
	Questionnaire   string         `json:"questionnaire,omitempty"`
	PanelID         string         `json:"panelId,omitempty"`
	// Superseded: a newer run replaced the requested run, whose outcome is unreadable.
	Superseded bool `json:"superseded,omitempty"`
}

type StudyFlow struct {
	dex.FlowDefaults
	api func() FieldworkAPI
}

func NewStudyFlow(api func() FieldworkAPI) *StudyFlow { return &StudyFlow{api: api} }

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startStudyFieldwork{api: f.api}),
		dex.DefineStep(awaitFieldworkProgress{api: f.api}),
		dex.DefineStep(stopRemainingFieldwork{api: f.api}),
		dex.DefineStep(closeStudy{}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{StudyInputAttr, StudyStatusAttr, PanelsAttr, ReportAttr},
	}
}

func (*StudyFlow) GetRPCs() []dex.RPCDef { return nil }

// forEach runs fn for each index with bounded concurrency; returns the first error.
func forEach(ctx context.Context, n, workers int, fn func(i int) error) error {
	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		first error
		idx   = make(chan int)
	)
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range idx {
				if err := fn(i); err != nil {
					mu.Lock()
					if first == nil {
						first = err
					}
					mu.Unlock()
				}
			}
		}()
	}
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			break
		}
		idx <- i
	}
	close(idx)
	wg.Wait()
	if first == nil {
		first = ctx.Err()
	}
	return first
}

const workers = 16

func studyStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     5 * time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: 30 * time.Second,
			TotalDuration: 6 * time.Hour,
		},
	}
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Start fieldwork on every panel of the study, joining fieldwork that is already running."
type startStudyFieldwork struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
	api func() FieldworkAPI
}

func (startStudyFieldwork) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (s startStudyFieldwork) Execute(ctx dex.Context, in StudyInput) (*dex.StepDecision, error) {
	if err := in.Validate(); err != nil {
		if e := StudyStatusAttr.Set(ctx, "rejected"); e != nil {
			return nil, e
		}
		return dex.ForceFail("invalid study: " + err.Error()), nil
	}
	api := s.api()
	recs := make([]PanelRecord, len(in.Panels))
	err := forEach(ctx, len(in.Panels), workers, func(i int) error {
		fw := FieldworkNumber(in.StudyNumber, in.Panels[i])
		rec := PanelRecord{PanelID: in.Panels[i], FieldworkNumber: fw, State: StatusRunning}
		// The request ID is stable for this study run, so retries of this Step
		// attach to the run they already started.
		reqID := ctx.FlowID() + "/" + ctx.RunID() + "/start/" + fw
		runID, err := api.StartFieldwork(ctx, FieldworkInput{FieldworkNumber: fw, PanelID: in.Panels[i], Questionnaire: in.Questionnaire}, reqID)
		var mismatch *FieldworkConflictError
		switch {
		case errors.As(err, &mismatch):
			rec.State, rec.Reason = StatusFailed, mismatch.Error()
		case err != nil:
			return err
		default:
			rec.RunID = runID
		}
		recs[i] = rec
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := PanelsAttr.Set(ctx, recs); err != nil {
		return nil, err
	}
	if err := StudyStatusAttr.Set(ctx, "running"); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFieldworkProgress{}, pollInput{}), nil
}

// FieldworkConflictError: the fieldwork number is already running for other work.
type FieldworkConflictError struct{ Msg string }

func (e *FieldworkConflictError) Error() string { return e.Msg }

func endedCount(recs []PanelRecord) int {
	n := 0
	for _, r := range recs {
		if r.State != StatusRunning {
			n++
		}
	}
	return n
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Wait a poll interval, read each running fieldwork's run status, and decide whether the study can close."
type awaitFieldworkProgress struct {
	dex.StepDefaults
	api func() FieldworkAPI
}

func (awaitFieldworkProgress) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (awaitFieldworkProgress) WaitFor(_ dex.Context, in pollInput) (*dex.Wait, error) {
	return dex.Until(dex.Timer(pollInterval(in.N))), nil
}

func (s awaitFieldworkProgress) Execute(ctx dex.Context, in pollInput) (*dex.StepDecision, error) {
	recs, err := PanelsAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	studyIn, err := StudyInputAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	api := s.api()
	var open []int
	for i, r := range recs {
		if r.State == StatusRunning {
			open = append(open, i)
		}
	}
	err = forEach(ctx, len(open), workers, func(k int) error {
		i := open[k]
		view, err := api.ReadFieldwork(ctx, recs[i].FieldworkNumber, recs[i].RunID)
		if err != nil {
			return err
		}
		applyView(&recs[i], view)
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := PanelsAttr.Set(ctx, recs); err != nil {
		return nil, err
	}
	done := endedCount(recs)
	switch studyIn.Kind {
	case KindQuick:
		if done >= (len(recs)+1)/2 {
			return dex.GoTo(stopRemainingFieldwork{}, nil), nil
		}
	default:
		if done == len(recs) {
			return dex.GoTo(closeStudy{}, nil), nil
		}
	}
	return dex.GoTo(awaitFieldworkProgress{}, pollInput{N: in.N + 1}), nil
}

// applyView updates a record from the fieldwork's run view.
func applyView(rec *PanelRecord, v FieldworkView) {
	switch {
	case v.Superseded:
		rec.State, rec.Reason = StatusFailed, "fieldwork ended and was restarted by someone else; its result is no longer readable"
	case v.Open:
		// still going
	case v.State.Status == StatusCompleted || v.State.Status == StatusFailed || v.State.Status == StatusStopped:
		rec.State, rec.ResponseCount, rec.Reason = v.State.Status, v.State.ResponseCount, v.State.Reason
	default:
		rec.State, rec.Reason = StatusFailed, "fieldwork run ended as "+v.FlowStatus+" without a result"
	}
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Stop every fieldwork still going so it stops paying respondents, and record what ended and what was stopped."
type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	api func() FieldworkAPI
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions { return studyStepOptions() }

func (s stopRemainingFieldwork) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	recs, err := PanelsAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	api := s.api()
	var open []int
	for i, r := range recs {
		if r.State == StatusRunning {
			open = append(open, i)
		}
	}
	err = forEach(ctx, len(open), workers, func(k int) error {
		rec := &recs[open[k]]
		st, err := api.StopFieldwork(ctx, rec.FieldworkNumber)
		if err != nil {
			return err
		}
		switch st.Status {
		case StatusStopped:
			rec.State, rec.StopOrdered = StatusStopped, true
		case StatusCompleted:
			rec.State, rec.ResponseCount = StatusCompleted, st.ResponseCount
		case StatusFailed:
			rec.State, rec.Reason = StatusFailed, "panel reported failure"
		default:
			return fmt.Errorf("fieldwork %s still %q after stop", rec.FieldworkNumber, st.Status)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := PanelsAttr.Set(ctx, recs); err != nil {
		return nil, err
	}
	return dex.GoTo(closeStudy{}, nil), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Build the study report, store it for researchers and close the study."
type closeStudy struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func toReportPanel(r PanelRecord) ReportPanel {
	rp := ReportPanel{PanelID: r.PanelID, FieldworkNumber: r.FieldworkNumber, Outcome: r.State, Reason: r.Reason}
	if r.State == StatusCompleted {
		c := r.ResponseCount
		rp.ResponseCount = &c
	}
	return rp
}

func (closeStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	in, err := StudyInputAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	recs, err := PanelsAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	report := StudyReport{StudyNumber: in.StudyNumber, Kind: in.Kind}
	for _, r := range recs {
		if in.Kind == KindQuick {
			if r.StopOrdered {
				report.StoppedFieldworkNumbers = append(report.StoppedFieldworkNumbers, r.FieldworkNumber)
			} else if r.State != StatusRunning {
				report.EndedPanels = append(report.EndedPanels, toReportPanel(r))
			}
		} else {
			report.Panels = append(report.Panels, toReportPanel(r))
		}
	}
	if err := ReportAttr.Set(ctx, report); err != nil {
		return nil, err
	}
	if err := StudyStatusAttr.Set(ctx, "closed"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(report), nil
}
