package survey

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type StudyRequest struct {
	Number        string  `json:"study_number"`
	Questionnaire string  `json:"questionnaire"`
	Kind          string  `json:"kind"`
	Panels        []Panel `json:"panels"`
}

type Panel struct {
	ID              string `json:"panel_id"`
	FieldworkNumber string `json:"fieldwork_number"`
}

func (r *StudyRequest) UnmarshalJSON(data []byte) error {
	type studyObject StudyRequest
	wire := struct {
		*studyObject
		Panels []json.RawMessage `json:"panels"`
	}{studyObject: (*studyObject)(r)}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&wire); err != nil {
		return err
	}
	r.Panels = make([]Panel, len(wire.Panels))
	for index, raw := range wire.Panels {
		var err error
		if len(raw) != 0 && raw[0] == '"' {
			err = json.Unmarshal(raw, &r.Panels[index].ID)
		} else {
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.DisallowUnknownFields()
			err = decoder.Decode(&r.Panels[index])
		}
		if err != nil {
			return fmt.Errorf("panel %d: %w", index+1, err)
		}
	}
	return nil
}

func (r StudyRequest) normalized() (StudyRequest, error) {
	if blank(r.Number) || blank(r.Questionnaire) {
		return StudyRequest{}, errors.New("study_number and questionnaire are required")
	}
	if r.Kind != "full" && r.Kind != "quick" {
		return StudyRequest{}, errors.New("kind must be full or quick")
	}
	if len(r.Panels) < 2 || len(r.Panels) > 500 {
		return StudyRequest{}, errors.New("a study must have 2 to 500 panels")
	}
	r.Panels = append([]Panel(nil), r.Panels...)
	panels := make(map[string]bool, len(r.Panels))
	numbers := make(map[string]bool, len(r.Panels))
	for i, panel := range r.Panels {
		if blank(panel.ID) || panels[panel.ID] {
			return StudyRequest{}, fmt.Errorf("panel ID %q must be nonblank and unique within the study", panel.ID)
		}
		if panel.FieldworkNumber == "" {
			panel.FieldworkNumber = "FW-" + r.Number + "-" + panel.ID
		}
		if blank(panel.FieldworkNumber) || numbers[panel.FieldworkNumber] {
			return StudyRequest{}, fmt.Errorf("fieldwork number %q must be nonblank and unique within the study", panel.FieldworkNumber)
		}
		panels[panel.ID], numbers[panel.FieldworkNumber] = true, true
		r.Panels[i] = panel
	}
	return r, nil
}

type PanelResult struct {
	Panel
	RunID string `json:"run_id,omitempty"`
	Outcome
}

type StudyReport struct {
	StudyNumber string        `json:"study_number"`
	Kind        string        `json:"kind"`
	Ended       []PanelResult `json:"ended"`
	Stopped     []string      `json:"stopped_fieldwork_numbers"`
	NotAdmitted []Panel       `json:"not_admitted"`
}

type StudyProgress struct {
	Phase    string `json:"phase"`
	Pending  int    `json:"pending_admission"`
	Running  int    `json:"running"`
	Ended    int    `json:"ended"`
	Rejected int    `json:"not_admitted"`
	Target   int    `json:"target,omitempty"`
}

type studyLedger struct {
	Phase  string        `json:"phase"`
	Panels []PanelResult `json:"panels"`
}

var (
	studyRequest  = dex.DefineAttribute[StudyRequest]("study-request")
	studyProgress = dex.DefineAttribute[StudyProgress]("study-progress")
	studyResults  = dex.DefineAttribute[studyLedger]("study-results")
	studyReport   = dex.DefineAttribute[StudyReport]("study-report")
	panelUpdates  = dex.DefineChannel[panelUpdate]("panel-updates")
)

type StudyFlow struct {
	dex.FlowDefaults
	app *Application
}

func (flow *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(dispatchPanels{}),
		dex.DefineStep(admitPanel{app: flow.app}),
		dex.DefineStep(observePanel{app: flow.app}),
		dex.DefineStep(collectPanelUpdates{}),
		dex.DefineStep(requestPanelStop{app: flow.app}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{studyRequest, studyProgress, studyResults, studyReport},
		Channels:   []dex.ChannelDef{panelUpdates},
	}
}

func (flow *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// dex:field attribute-key:study-progress value-type:json editable:false description:"Study progress"
func (*StudyFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	progress, err := studyProgress.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-progress": progress}}, nil
}

// dex:field attribute-key:study-report value-type:json editable:false description:"Final study report"
func (*StudyFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	var report any
	value, err := studyReport.Get(ctx)
	var unset *dex.AttributeNotFoundError
	if err == nil {
		report = value
	} else if !errors.As(err, &unset) {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-report": report}}, nil
}

type claimedPanel struct {
	Index int
	Panel
	Claim
}

type panelUpdate struct {
	Index int
	Claim
	Outcome
}

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Dispatch an independent admission attempt for every requested panel."
type dispatchPanels struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (dispatchPanels) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	request, err := studyRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	ledger := studyLedger{Phase: "admitting", Panels: make([]PanelResult, len(request.Panels))}
	moves := make([]dex.StepMovement, 0, len(request.Panels)+1)
	for index, panel := range request.Panels {
		ledger.Panels[index] = PanelResult{Panel: panel, Outcome: Outcome{Status: "pending"}}
		moves = append(moves, dex.MovementOf(admitPanel{}, index))
	}
	if err := studyResults.Set(ctx, ledger); err != nil {
		return nil, err
	}
	moves = append(moves, dex.MovementOf(collectPanelUpdates{}, nil))
	return dex.GoToMany(moves...), nil
}

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Claim a matching fieldwork run or report a conflicting panel as not admitted."
type admitPanel struct {
	dex.StepDefaultsNoWaitFor[int]
	app *Application
}

func (step admitPanel) Execute(ctx dex.Context, index int) (*dex.StepDecision, error) {
	study, err := studyRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	panel := study.Panels[index]
	request := FieldworkRequest{Number: panel.FieldworkNumber, PanelID: panel.ID, Questionnaire: study.Questionnaire}
	requestID := fmt.Sprintf("study/%s/%d", ctx.RunID(), index)
	claim, err := step.app.startFieldwork(ctx, request, requestID)
	if errors.Is(err, ErrFieldworkConflict) {
		if err := panelUpdates.Publish(ctx, panelUpdate{Index: index, Outcome: Outcome{Status: "not_admitted"}}); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	if err != nil {
		return nil, err
	}
	if err := panelUpdates.Publish(ctx, panelUpdate{Index: index, Claim: claim, Outcome: Outcome{Status: "running"}}); err != nil {
		return nil, err
	}
	return dex.GoTo(observePanel{}, claimedPanel{Index: index, Panel: panel, Claim: claim}), nil
}

// dex:group group-id:observe group-label:"Track outcomes"
// dex:explanation text:"Reconcile the terminal outcome of the exact fieldwork run admitted for the panel."
type observePanel struct {
	dex.StepDefaults
	app *Application
}

func (observePanel) WaitFor(ctx dex.Context, _ claimedPanel) (*dex.Wait, error) {
	delay := min(providerPollInterval(ctx.FlowStartedAt()), 15*time.Second)
	return dex.Until(dex.Timer(delay)), nil
}

func (step observePanel) Execute(ctx dex.Context, panel claimedPanel) (*dex.StepDecision, error) {
	id := fieldworkID(panel.FieldworkNumber)
	info, err := step.app.Client.DescribeFlowRun(ctx, id, panel.RunID)
	if err == nil && info.Status == dex.FlowRunning {
		return dex.GoTo(observePanel{}, panel), nil
	}
	if err != nil && !flowMissing(err) {
		return nil, err
	}
	outcome := Outcome{Status: "failed", Reason: "fieldwork_run_unavailable"}
	if err == nil {
		recorded, err := step.app.readFieldworkOutcome(ctx, info)
		switch {
		case err == nil:
			outcome = recorded
		case !flowMissing(err):
			return nil, err
		}
	}
	if err := panelUpdates.Publish(ctx, panelUpdate{Index: panel.Index, Claim: panel.Claim, Outcome: outcome}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:report group-label:"Close study"
// dex:explanation text:"Count ended panels, dispatch any needed stops and commit the final report."
type collectPanelUpdates struct {
	dex.StepDefaults
}

func (collectPanelUpdates) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(panelUpdates.AtLeast(1)), nil
}

func (collectPanelUpdates) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	ledger, err := studyResults.Get(ctx)
	if err != nil {
		return nil, err
	}
	request, err := studyRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	updates, err := panelUpdates.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	for _, update := range updates {
		panel := &ledger.Panels[update.Index]
		panel.RunID = update.RunID
		panel.Outcome = update.Outcome
	}

	progress := ledger.progress(request.Kind)
	if progress.Target != 0 && progress.Ended >= progress.Target {
		ledger.Phase = "stopping"
	} else if progress.Pending == 0 {
		ledger.Phase = "running"
	}
	moves := []dex.StepMovement{dex.MovementOf(collectPanelUpdates{}, nil)}
	if ledger.Phase == "stopping" {
		for index, panel := range ledger.Panels {
			if panel.Status != "running" {
				continue
			}
			ledger.Panels[index].Status = "stopping"
			stop := claimedPanel{Index: index, Panel: panel.Panel, Claim: Claim{RunID: panel.RunID}}
			moves = append(moves, dex.MovementOf(requestPanelStop{}, stop))
		}
	}
	closed := progress.Pending == 0 && progress.Running == 0
	if closed {
		ledger.Phase = "closed"
	}
	progress.Phase = ledger.Phase
	if err := studyResults.Set(ctx, ledger); err != nil {
		return nil, err
	}
	if err := studyProgress.Set(ctx, progress); err != nil {
		return nil, err
	}
	if closed {
		report := ledger.report(request)
		if err := studyReport.Set(ctx, report); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(report), nil
	}
	return dex.GoToMany(moves...), nil
}

func (ledger studyLedger) progress(kind string) StudyProgress {
	progress := StudyProgress{Phase: ledger.Phase}
	if kind == "quick" {
		progress.Target = (len(ledger.Panels) + 1) / 2
	}
	for _, panel := range ledger.Panels {
		switch panel.Status {
		case "pending":
			progress.Pending++
		case "not_admitted":
			progress.Rejected++
		case "running", "stopping":
			progress.Running++
		default:
			progress.Ended++
		}
	}
	return progress
}

func (ledger studyLedger) report(request StudyRequest) StudyReport {
	report := StudyReport{
		StudyNumber: request.Number, Kind: request.Kind,
		Ended: []PanelResult{}, Stopped: []string{}, NotAdmitted: []Panel{},
	}
	for _, panel := range ledger.Panels {
		switch {
		case panel.Status == "not_admitted":
			report.NotAdmitted = append(report.NotAdmitted, panel.Panel)
		case panel.Status == "stopped" && request.Kind == "quick":
			report.Stopped = append(report.Stopped, panel.FieldworkNumber)
		default:
			if panel.Status == "stopped" {
				panel.Status = "failed"
				if panel.Reason == "" {
					panel.Reason = "fieldwork_stopped"
				}
			}
			report.Ended = append(report.Ended, panel)
		}
	}
	return report
}

// dex:group group-id:stop group-label:"Stop remaining fieldwork"
// dex:explanation text:"Request payment cleanup on the admitted run without targeting a later retry."
type requestPanelStop struct {
	dex.StepDefaultsNoWaitFor[claimedPanel]
	app *Application
}

func (step requestPanelStop) Execute(ctx dex.Context, panel claimedPanel) (*dex.StepDecision, error) {
	err := step.app.requestStop(ctx, panel.FieldworkNumber, panel.RunID)
	if err != nil && !flowMissing(err) {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

func studyID(number string) string { return businessFlowID("study", number) }

type StudyView struct {
	Request    StudyRequest  `json:"request"`
	RunID      string        `json:"run_id"`
	FlowStatus string        `json:"flow_status"`
	Progress   StudyProgress `json:"progress"`
	Report     *StudyReport  `json:"report,omitempty"`
}

func (app *Application) GetStudy(ctx context.Context, number string) (StudyView, error) {
	id := studyID(number)
	info, err := app.Client.DescribeFlow(ctx, id)
	if err != nil {
		return StudyView{}, err
	}
	view := StudyView{RunID: info.RunID, FlowStatus: info.Status.String()}
	var report StudyReport
	read, err := app.Client.GetFlowRunAttributes(ctx, id, info.RunID,
		dex.ReadAttribute(studyRequest, &view.Request),
		dex.ReadAttribute(studyProgress, &view.Progress),
		dex.ReadAttribute(studyReport, &report),
	)
	if err == nil && read.IsSet(studyReport) {
		view.Report = &report
	}
	return view, err
}
