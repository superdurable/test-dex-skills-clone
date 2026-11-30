package flows

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	reconcileEvery = 30 * time.Second
	admitWorkers   = 16
)

type StudyInput struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

// Panel states in a study.
const (
	PanelRunning     = "running"      // admitted, fieldwork still going
	PanelNotAdmitted = "not_admitted" // fieldwork number already running for different details
	PanelEnded       = "ended"        // fieldwork ended; Outcome holds how
)

type PanelState struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	RunID           string `json:"runId,omitempty"`
	State           string `json:"state"`
	Outcome         string `json:"outcome,omitempty"` // completed | failed | stopped | timed_out
	ResponseCount   int    `json:"responseCount,omitempty"`
	StoppedByStudy  bool   `json:"stoppedByStudy,omitempty"`
}

type FieldworkReport struct {
	FieldworkNumber string           `json:"fieldworkNumber"`
	RunID           string           `json:"runId"`
	Outcome         FieldworkOutcome `json:"outcome"`
}

// PanelReport is one line of the study report.
type PanelReport struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Outcome         string `json:"outcome"` // completed | failed | stopped | timed_out
	ResponseCount   int    `json:"responseCount"`
	Failed          bool   `json:"failed,omitempty"`
}

type StudyReport struct {
	StudyNumber string `json:"studyNumber"`
	Kind        string `json:"kind"`
	Status      string `json:"status"` // starting | running | closed
	// Ended: full study = every admitted panel; quick study = panels that ended before it closed.
	Ended []PanelReport `json:"ended"`
	// StillRunning lists admitted panels whose fieldwork has not ended yet (open study only).
	StillRunning []string `json:"stillRunning,omitempty"`
	// StoppedFieldworks lists fieldwork numbers a quick study stopped when it closed.
	StoppedFieldworks []string `json:"stoppedFieldworks,omitempty"`
	// NotAdmitted lists panels whose fieldwork number was already running for different details.
	NotAdmitted []PanelReport `json:"notAdmitted,omitempty"`
}

var (
	StudyInputAttr  = dex.DefineAttribute[StudyInput]("study-input")
	StudyStatusAttr = dex.DefineAttribute[string]("study-status")
	PanelsAttr      = dex.DefineAttribute[[]PanelState]("study-panels")
	FinalReportAttr = dex.DefineAttribute[StudyReport]("study-report")
	Reports         = dex.DefineChannel[FieldworkReport]("fieldwork-reports")
)

func FieldworkNumber(studyNumber, panelID string) string {
	return "FW-" + studyNumber + "-" + panelID
}

func StudyFlowID(studyNumber string) string { return "study-" + studyNumber }

// BuildReport derives the report from the study's committed state.
func BuildReport(in StudyInput, status string, panels []PanelState) StudyReport {
	r := StudyReport{StudyNumber: in.StudyNumber, Kind: in.Kind, Status: status}
	for _, p := range panels {
		line := PanelReport{PanelID: p.PanelID, FieldworkNumber: p.FieldworkNumber, Outcome: p.Outcome, ResponseCount: p.ResponseCount, Failed: p.Outcome == OutcomeFailed}
		switch {
		case p.State == PanelNotAdmitted:
			line.Outcome = ""
			r.NotAdmitted = append(r.NotAdmitted, line)
		case p.State == PanelEnded:
			r.Ended = append(r.Ended, line)
		case p.StoppedByStudy:
			r.StoppedFieldworks = append(r.StoppedFieldworks, p.FieldworkNumber)
		default:
			r.StillRunning = append(r.StillRunning, p.PanelID)
		}
	}
	return r
}

type StudyFlow struct {
	dex.FlowDefaults
	client func() *dex.Client
	fw     *FieldworkFlow
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(admitPanels{client: f.client, fw: f.fw}),
		dex.DefineStep(monitorFieldwork{client: f.client}),
		dex.DefineStep(stopRemainingFieldwork{client: f.client, fw: f.fw}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{StudyInputAttr, StudyStatusAttr, PanelsAttr, FinalReportAttr},
		Channels:   []dex.ChannelDef{Reports},
	}
}

func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.ReportFieldwork, nil), dex.DefineRPC(f.GetStudyReport, nil)}
}

// ReportFieldwork is the fast path by which a fieldwork tells its study that it ended.
func (*StudyFlow) ReportFieldwork(ctx dex.Context, r FieldworkReport) (*dex.RPCResult[dex.None], error) {
	if err := Reports.Publish(ctx, r); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*StudyFlow) GetStudyReport(ctx dex.Context, _ dex.None) (*dex.RPCResult[StudyReport], error) {
	in, err := StudyInputAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	status, _ := StudyStatusAttr.Get(ctx)
	panels, _ := PanelsAttr.Get(ctx)
	return &dex.RPCResult[StudyReport]{Output: BuildReport(in, status, panels)}, nil
}

func notFoundAttr(err error) bool {
	var nf *dex.AttributeNotFoundError
	return errors.As(err, &nf)
}

// ---- admission ----

type admitPanels struct {
	dex.StepDefaultsNoWaitFor[StudyInput]
	client func() *dex.Client
	fw     *FieldworkFlow
}

func (admitPanels) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Minute, HeartbeatTimeout: 10 * time.Minute}
}

func (s admitPanels) Execute(ctx dex.Context, in StudyInput) (*dex.StepDecision, error) {
	if len(in.Panels) < 2 || len(in.Panels) > 500 || (in.Kind != KindFull && in.Kind != KindQuick) {
		return dex.ForceFail("invalid study: needs 2..500 panels and kind full or quick"), nil
	}
	if err := StudyInputAttr.Set(ctx, in); err != nil {
		return nil, err
	}
	states := make([]PanelState, len(in.Panels))
	errs := make([]error, len(in.Panels))
	var wg sync.WaitGroup
	sem := make(chan struct{}, admitWorkers)
	for i, p := range in.Panels {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			states[i], errs[i] = s.admitOne(ctx, in, p)
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return nil, err // every start is idempotent, so the retry repeats them safely
	}
	if err := PanelsAttr.Set(ctx, states); err != nil {
		return nil, err
	}
	if err := StudyStatusAttr.Set(ctx, "running"); err != nil {
		return nil, err
	}
	return dex.GoTo(monitorFieldwork{client: s.client}, nil), nil
}

func (s admitPanels) admitOne(ctx dex.Context, in StudyInput, panelID string) (PanelState, error) {
	fwNo := FieldworkNumber(in.StudyNumber, panelID)
	st := PanelState{PanelID: panelID, FieldworkNumber: fwNo}
	want := FieldworkRequest{FieldworkNumber: fwNo, PanelID: panelID, Questionnaire: in.Questionnaire, ReportTo: ctx.FlowID()}
	attr, err := dex.InitialAttribute(FieldworkRequestAttr, want)
	if err != nil {
		return st, err
	}
	reqID := "study-start:" + ctx.FlowID() + ":" + ctx.RunID() + ":" + fwNo
	timeout := FieldworkMaxDuration
	cl := s.client()
	for attempt := 0; attempt < 5; attempt++ {
		runID, err := cl.StartFlow(ctx, s.fw, fwNo, want, dex.StartFlowOptions{
			RequestID:      &reqID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
			Timeout:        &timeout,
			TimeoutPolicy:  dex.TimeoutHandler,
			Attributes:     []dex.InitialAttributeDef{attr},
		})
		var already *dex.FlowAlreadyStartedError
		if err == nil {
			st.RunID, st.State = runID, PanelRunning
			return st, nil
		}
		if !errors.As(err, &already) {
			return st, err
		}
		// Another request owns the latest run. Admit only if it is running for the same details.
		info, err := cl.DescribeFlow(ctx, fwNo)
		if err != nil {
			return st, err
		}
		if info.Status != dex.FlowRunning {
			continue // it ended meanwhile; the reuse policy now lets us start
		}
		var other FieldworkRequest
		if _, err := cl.GetFlowRunAttributes(ctx, fwNo, info.RunID, dex.ReadAttribute(FieldworkRequestAttr, &other)); err != nil {
			return st, err
		}
		if other.PanelID == want.PanelID && other.Questionnaire == want.Questionnaire {
			st.RunID, st.State = info.RunID, PanelRunning // join the same fieldwork
			return st, nil
		}
		st.State = PanelNotAdmitted
		return st, nil
	}
	return st, errors.New("could not settle start of " + fwNo)
}

// ---- monitoring ----

type monitorFieldwork struct {
	dex.StepDefaults
	client func() *dex.Client
}

func (monitorFieldwork) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.AnyOf(Reports.AtLeast(1), dex.Timer(reconcileEvery)), nil
}

func (s monitorFieldwork) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	in, err := StudyInputAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	panels, err := PanelsAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	fired := ctx.HasTimerFired()
	var reports []FieldworkReport
	if !fired {
		if reports, err = Reports.GetConditionResults(ctx); err != nil {
			return nil, err
		}
	}
	changed := false
	idx := map[string]int{}
	for i, p := range panels {
		idx[p.FieldworkNumber] = i
	}
	for _, r := range reports {
		i, ok := idx[r.FieldworkNumber]
		if !ok || panels[i].State != PanelRunning || panels[i].RunID != r.RunID {
			continue
		}
		panels[i].State, panels[i].Outcome, panels[i].ResponseCount = PanelEnded, r.Outcome.Status, r.Outcome.ResponseCount
		changed = true
	}
	if fired {
		ch, err := s.reconcile(ctx, panels)
		if err != nil {
			return nil, err
		}
		changed = changed || ch
	}
	if changed {
		if err := PanelsAttr.Set(ctx, panels); err != nil {
			return nil, err
		}
	}
	admitted, ended := 0, 0
	for _, p := range panels {
		if p.State == PanelRunning || p.State == PanelEnded {
			admitted++
		}
		if p.State == PanelEnded {
			ended++
		}
	}
	target := admitted
	if in.Kind == KindQuick {
		if half := (len(in.Panels) + 1) / 2; half < target {
			target = half
		}
	}
	if ended < target {
		return dex.GoTo(monitorFieldwork{client: s.client}, nil), nil
	}
	if in.Kind == KindQuick && ended < admitted {
		return dex.GoTo(stopRemainingFieldwork{client: s.client}, nil), nil
	}
	return closeStudy(ctx, in, panels)
}

func closeStudy(ctx dex.Context, in StudyInput, panels []PanelState) (*dex.StepDecision, error) {
	if err := StudyStatusAttr.Set(ctx, "closed"); err != nil {
		return nil, err
	}
	rep := BuildReport(in, "closed", panels)
	if err := FinalReportAttr.Set(ctx, rep); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(rep), nil
}

// reconcile reads the status of each claimed run that is still unresolved.
func (s monitorFieldwork) reconcile(ctx dex.Context, panels []PanelState) (bool, error) {
	return reconcilePanels(ctx, s.client(), panels)
}

func reconcilePanels(ctx context.Context, cl *dex.Client, panels []PanelState) (bool, error) {
	var mu sync.Mutex
	changed := false
	errs := make([]error, len(panels))
	var wg sync.WaitGroup
	sem := make(chan struct{}, admitWorkers)
	for i := range panels {
		if panels[i].State != PanelRunning {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			out, ended, err := fieldworkOutcome(ctx, cl, panels[i].FieldworkNumber, panels[i].RunID)
			if err != nil {
				errs[i] = err
				return
			}
			if ended {
				mu.Lock()
				panels[i].State, panels[i].Outcome, panels[i].ResponseCount = PanelEnded, out.Status, out.ResponseCount
				changed = true
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	return changed, errors.Join(errs...)
}

// fieldworkOutcome reads the status of one claimed run. A run that closed without recording an
// outcome (stopped through Dex, failed, purged) counts as failed fieldwork.
func fieldworkOutcome(ctx context.Context, cl *dex.Client, fwNo, runID string) (FieldworkOutcome, bool, error) {
	info, err := cl.DescribeFlowRun(ctx, fwNo, runID)
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return FieldworkOutcome{Status: OutcomeFailed}, true, nil
	}
	if err != nil {
		return FieldworkOutcome{}, false, err
	}
	if info.Status == dex.FlowRunning {
		return FieldworkOutcome{}, false, nil
	}
	var out FieldworkOutcome
	res, err := cl.GetFlowRunAttributes(ctx, fwNo, runID, dex.ReadAttribute(FieldworkOutcomeAttr, &out))
	if errors.As(err, &nf) {
		return FieldworkOutcome{Status: OutcomeFailed}, true, nil
	}
	if err != nil {
		return FieldworkOutcome{}, false, err
	}
	_ = res
	if out.Status == "" {
		out = FieldworkOutcome{Status: OutcomeFailed}
	}
	return out, true, nil
}

// ---- quick study: stop what is still going ----

type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	client func() *dex.Client
	fw     *FieldworkFlow
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Minute, HeartbeatTimeout: 10 * time.Minute}
}

func (s stopRemainingFieldwork) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	in, err := StudyInputAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	panels, err := PanelsAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	cl := s.client()
	errs := make([]error, len(panels))
	var wg sync.WaitGroup
	sem := make(chan struct{}, admitWorkers)
	for i := range panels {
		if panels[i].State != PanelRunning {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			rid := "study-stop:" + ctx.FlowID() + ":" + ctx.RunID() + ":" + panels[i].FieldworkNumber
			err := cl.InvokeRPCWithOptions(ctx, panels[i].FieldworkNumber, s.fw.StopFieldwork,
				StopRequest{Reason: "quick study " + in.StudyNumber + " closed"}, nil, dex.RPCInvokeOptions{RequestID: &rid})
			var notActive *dex.FlowNotActiveOrNotFoundError
			var nf *dex.FlowNotFoundError
			switch {
			case err == nil:
				panels[i].StoppedByStudy = true
			case errors.As(err, &notActive) || errors.As(err, &nf):
				// It ended before our stop arrived: record how it ended instead.
				out, ended, e := fieldworkOutcome(ctx, cl, panels[i].FieldworkNumber, panels[i].RunID)
				if e != nil {
					errs[i] = e
				} else if ended {
					panels[i].State, panels[i].Outcome, panels[i].ResponseCount = PanelEnded, out.Status, out.ResponseCount
				} else {
					errs[i] = err
				}
			default:
				errs[i] = err
			}
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	if err := PanelsAttr.Set(ctx, panels); err != nil {
		return nil, err
	}
	return closeStudy(ctx, in, panels)
}
