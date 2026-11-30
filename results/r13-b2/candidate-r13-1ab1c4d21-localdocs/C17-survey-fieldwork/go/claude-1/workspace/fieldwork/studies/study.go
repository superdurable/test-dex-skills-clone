package studies

import (
	"context"
	"errors"
	"sort"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	StateStarting = "starting"
	StateFielding = "fielding"
	StateClosed   = "closed"
)

type StudyInput struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
	Polls         int      `json:"polls,omitempty"`
	// Remaining holds the fieldwork numbers to stop (quick studies only).
	Remaining []string `json:"remaining,omitempty"`
}

// FieldworkNumberFor derives the fieldwork number of one panel of a study.
func FieldworkNumberFor(studyNumber, panel string) string {
	return "FW-" + studyNumber + "-" + panel
}

// StudyFlowID is the Flow ID of a study.
func StudyFlowID(studyNumber string) string { return "study-" + studyNumber }

// PanelOutcome is one panel's ended fieldwork.
type PanelOutcome struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Status          string `json:"status"` // completed, failed, stopped
	ResponseCount   int    `json:"responseCount,omitempty"`
	FieldworkFailed bool   `json:"fieldworkFailed,omitempty"`
}

// Report is the closed study's report.
type Report struct {
	StudyNumber string         `json:"studyNumber"`
	Kind        string         `json:"kind"`
	Panels      []PanelOutcome `json:"panels"`
	// StoppedFieldwork lists fieldwork numbers stopped when a quick study closed.
	StoppedFieldwork []string `json:"stoppedFieldwork,omitempty"`
}

type StudyView struct {
	State  string                  `json:"state"`
	Info   StudyInput              `json:"info"`
	Ended  map[string]PanelOutcome `json:"ended"`
	Report *Report                 `json:"report,omitempty"`
}

var (
	StudyInfoAttr  = dex.DefineAttribute[StudyInput]("study-info")
	StudyStateAttr = dex.DefineAttribute[string]("study-state")
	EndedAttr      = dex.DefineAttribute[map[string]PanelOutcome]("ended-panels")
	ReportAttr     = dex.DefineAttribute[Report]("study-report")
)

func studyPollInterval(polls int) time.Duration { return pollInterval(polls) }

// StudyFlow runs fieldwork on all panels of one study and closes per its kind.
type StudyFlow struct {
	dex.FlowDefaults
	fieldwork *FieldworkFlow
	panel     *PanelClient
	client    func() *dex.Client
}

func NewStudyFlow(fieldwork *FieldworkFlow, panel *PanelClient, client func() *dex.Client) *StudyFlow {
	return &StudyFlow{fieldwork: fieldwork, panel: panel, client: client}
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startStudyFieldwork{f: f}),
		dex.DefineStep(awaitPanels{f: f}),
		dex.DefineStep(stopRemainingFieldwork{f: f}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{StudyInfoAttr, StudyStateAttr, EndedAttr, ReportAttr},
	}
}

func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.GetStudy, nil)}
}

// GetStudy is read-only, so researchers can read the report of a closed study too.
func (*StudyFlow) GetStudy(ctx dex.Context, _ dex.None) (*dex.RPCResult[StudyView], error) {
	var v StudyView
	var nf *dex.AttributeNotFoundError
	if info, err := StudyInfoAttr.Get(ctx); err == nil {
		v.Info = info
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	if st, err := StudyStateAttr.Get(ctx); err == nil {
		v.State = st
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	if e, err := EndedAttr.Get(ctx); err == nil {
		v.Ended = e
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	if r, err := ReportAttr.Get(ctx); err == nil {
		v.Report = &r
	} else if !errors.As(err, &nf) {
		return nil, err
	}
	return &dex.RPCResult[StudyView]{Output: v}, nil
}

// forEach runs fn over items with bounded concurrency; the first error wins.
func forEach[T any](ctx context.Context, items []T, limit int, fn func(T) error) error {
	var wg sync.WaitGroup
	sem := make(chan struct{}, limit)
	var mu sync.Mutex
	var first error
	for _, it := range items {
		sem <- struct{}{}
		wg.Add(1)
		go func(it T) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := fn(it); err != nil {
				mu.Lock()
				if first == nil {
					first = err
				}
				mu.Unlock()
			}
		}(it)
	}
	wg.Wait()
	return first
}

func notFound(err error) bool {
	var a *dex.FlowNotActiveOrNotFoundError
	var b *dex.FlowNotFoundError
	return errors.As(err, &a) || errors.As(err, &b)
}

// dex:group Study
// dex:explanation text:"Starts the fieldwork Flow of every panel of the study."
type startStudyFieldwork struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
	f *StudyFlow
}

func (startStudyFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 10 * time.Minute, HeartbeatTimeout: 2 * time.Minute}
}

func (s startStudyFieldwork) Execute(ctx dex.Context, in StudyInput) (*dex.StepDecision, error) {
	if err := StudyInfoAttr.Set(ctx, in); err != nil {
		return nil, err
	}
	if err := StudyStateAttr.Set(ctx, StateStarting); err != nil {
		return nil, err
	}
	client := s.f.client()
	err := forEach(ctx, in.Panels, 16, func(panel string) error {
		fw := FieldworkNumberFor(in.StudyNumber, panel)
		fin := FieldworkInput{FieldworkNumber: fw, PanelID: panel, Questionnaire: in.Questionnaire}
		// The request ID is stable across retries of this start.
		opts := FieldworkStartOptions("study-start/" + ctx.FlowID() + "/" + ctx.RunID() + "/" + fw)
		_, err := client.StartFlow(ctx, s.f.fieldwork, fw, fin, opts)
		var already *dex.FlowAlreadyStartedError
		if errors.As(err, &already) {
			// Someone else is already running this fieldwork; the study joins it.
			return nil
		}
		if err != nil {
			return err
		}
		return ctx.RecordHeartbeat(nil)
	})
	if err != nil {
		return nil, err
	}
	if err := StudyStateAttr.Set(ctx, StateFielding); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitPanels{}, in), nil
}

// dex:group Study
// dex:explanation text:"Polls the panels' fieldwork and closes the study when its kind says so."
type awaitPanels struct {
	dex.StepDefaults
	f *StudyFlow
}

func (awaitPanels) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 5 * time.Minute, HeartbeatTimeout: 2 * time.Minute}
}

func (awaitPanels) WaitFor(_ dex.Context, in StudyInput) (*dex.Wait, error) {
	return dex.Until(dex.Timer(studyPollInterval(in.Polls))), nil
}

func (s awaitPanels) Execute(ctx dex.Context, in StudyInput) (*dex.StepDecision, error) {
	ended, err := EndedAttr.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if err != nil {
		if !errors.As(err, &nf) {
			return nil, err
		}
		ended = nil
	}
	if ended == nil {
		ended = map[string]PanelOutcome{}
	}
	var pending []string
	for _, p := range in.Panels {
		if _, ok := ended[p]; !ok {
			pending = append(pending, p)
		}
	}
	client := s.f.client()
	var mu sync.Mutex
	err = forEach(ctx, pending, 16, func(panel string) error {
		fw := FieldworkNumberFor(in.StudyNumber, panel)
		var res FieldworkResult
		r, err := client.GetAttributes(ctx, fw, dex.ReadAttribute(FieldworkResultAttr, &res))
		if err != nil {
			if notFound(err) {
				return nil
			}
			return err
		}
		if !r.IsSet(FieldworkResultAttr) {
			return nil
		}
		mu.Lock()
		ended[panel] = outcomeFrom(panel, fw, res)
		mu.Unlock()
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := EndedAttr.Set(ctx, ended); err != nil {
		return nil, err
	}
	need := len(in.Panels)
	if in.Kind == KindQuick {
		need = (len(in.Panels) + 1) / 2
	}
	if len(ended) < need {
		in.Polls++
		return dex.GoTo(awaitPanels{}, in), nil
	}
	if in.Kind == KindQuick && len(ended) < len(in.Panels) {
		var remaining []string
		for _, p := range in.Panels {
			if _, ok := ended[p]; !ok {
				remaining = append(remaining, FieldworkNumberFor(in.StudyNumber, p))
			}
		}
		in.Remaining = remaining
		return dex.GoTo(stopRemainingFieldwork{}, in), nil
	}
	return closeStudy(ctx, in, ended, nil)
}

func outcomeFrom(panel, fw string, res FieldworkResult) PanelOutcome {
	return PanelOutcome{PanelID: panel, FieldworkNumber: fw, Status: res.Status,
		ResponseCount: res.ResponseCount, FieldworkFailed: res.Status == StatusFailed}
}

func closeStudy(ctx dex.Context, in StudyInput, ended map[string]PanelOutcome, stopped []string) (*dex.StepDecision, error) {
	rep := Report{StudyNumber: in.StudyNumber, Kind: in.Kind, StoppedFieldwork: stopped}
	for _, p := range in.Panels { // panel order of the study
		if o, ok := ended[p]; ok {
			rep.Panels = append(rep.Panels, o)
		}
	}
	sort.Strings(rep.StoppedFieldwork)
	if err := ReportAttr.Set(ctx, rep); err != nil {
		return nil, err
	}
	if err := EndedAttr.Set(ctx, ended); err != nil {
		return nil, err
	}
	if err := StudyStateAttr.Set(ctx, StateClosed); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(rep), nil
}

// dex:group Study
// dex:explanation text:"Stops every fieldwork still going so it stops paying respondents, then closes the quick study."
type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
	f *StudyFlow
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 10 * time.Minute, HeartbeatTimeout: 2 * time.Minute}
}

func (s stopRemainingFieldwork) Execute(ctx dex.Context, in StudyInput) (*dex.StepDecision, error) {
	ended, err := EndedAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	panelOf := map[string]string{}
	for _, p := range in.Panels {
		panelOf[FieldworkNumberFor(in.StudyNumber, p)] = p
	}
	client := s.f.client()
	var mu sync.Mutex
	var stopped []string
	err = forEach(ctx, in.Remaining, 16, func(fw string) error {
		// Ask the fieldwork Flow to record the stop; a closed Flow is fine.
		if err := client.InvokeRPC(ctx, fw, s.f.fieldwork.RequestStop, StopRequest{RequestedBy: ctx.FlowID()}, nil); err != nil && !notFound(err) {
			return err
		}
		// Stop at the panel service ourselves too: this is what ends payments, and it is idempotent.
		st, err := s.f.panel.Stop(ctx, fw)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		if st.Status == StatusStopped {
			stopped = append(stopped, fw)
			return nil
		}
		// It ended on its own before the stop arrived.
		if st.Status == StatusCompleted && st.ResponseCount == 0 {
			if full, err := s.f.panel.Status(ctx, fw); err == nil {
				st = full
			}
		}
		ended[panelOf[fw]] = outcomeFrom(panelOf[fw], fw, resultFromPanel(st))
		return nil
	})
	if err != nil {
		return nil, err
	}
	return closeStudy(ctx, in, ended, stopped)
}
