package workflow

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type StudyRequest struct {
	Number        string       `json:"study_number"`
	Questionnaire string       `json:"questionnaire"`
	Kind          string       `json:"kind"`
	Panels        []StudyPanel `json:"panels"`
}

type StudyPanel struct {
	PanelID         string `json:"panel_id"`
	FieldworkNumber string `json:"fieldwork_number"`
}

func (r *StudyRequest) normalize() error {
	if err := validateIdentifier("study_number", r.Number); err != nil {
		return err
	}
	if err := validateQuestionnaire(r.Questionnaire); err != nil {
		return err
	}
	if r.Kind != "full" && r.Kind != "quick" {
		return fmt.Errorf("%w: kind must be full or quick", ErrInvalid)
	}
	if len(r.Panels) < 2 || len(r.Panels) > 500 {
		return fmt.Errorf("%w: study requires 2 to 500 panels", ErrInvalid)
	}
	panelIDs := make(map[string]bool, len(r.Panels))
	fieldworkNumbers := make(map[string]bool, len(r.Panels))
	for i := range r.Panels {
		panel := &r.Panels[i]
		if err := validateIdentifier("panel_id", panel.PanelID); err != nil {
			return err
		}
		if panel.FieldworkNumber == "" {
			panel.FieldworkNumber = "FW-" + stableID(r.Number, panel.PanelID)
		}
		if err := validateIdentifier("fieldwork_number", panel.FieldworkNumber); err != nil {
			return err
		}
		if panelIDs[panel.PanelID] || fieldworkNumbers[panel.FieldworkNumber] {
			return fmt.Errorf("%w: a study requires distinct panel IDs and fieldwork numbers", ErrInvalid)
		}
		panelIDs[panel.PanelID] = true
		fieldworkNumbers[panel.FieldworkNumber] = true
	}
	return nil
}

type panelProgress struct {
	StudyPanel
	Admission    string   `json:"admission"`
	AttemptID    string   `json:"attempt_id,omitempty"`
	Outcome      *Outcome `json:"outcome,omitempty"`
	StopAtCutoff bool     `json:"stop_at_cutoff,omitempty"`
}

type EndedPanel struct {
	StudyPanel
	Outcome
}

type Report struct {
	Number      string       `json:"study_number"`
	Kind        string       `json:"kind"`
	Ended       []EndedPanel `json:"ended"`
	Stopped     []string     `json:"stopped"`
	NotAdmitted []StudyPanel `json:"not_admitted"`
}

type StudyState struct {
	Number    string          `json:"study_number"`
	Kind      string          `json:"kind"`
	Phase     string          `json:"phase"`
	Panels    []panelProgress `json:"panels"`
	Report    *Report         `json:"report,omitempty"`
	RunID     string          `json:"run_id,omitempty"`
	DexStatus string          `json:"dex_status,omitempty"`
}

type panelEvent struct {
	Index     int      `json:"index"`
	Admission string   `json:"admission,omitempty"`
	AttemptID string   `json:"attempt_id,omitempty"`
	Outcome   *Outcome `json:"outcome,omitempty"`
}

type watchedPanel struct {
	Index   int     `json:"index"`
	Attempt Attempt `json:"attempt"`
}

var (
	studyState    = dex.DefineAttribute[StudyState]("study_state")
	questionnaire = dex.DefineAttribute[string]("questionnaire")
	panelEvents   = dex.DefineChannel[panelEvent]("panel_events")
)

type StudyFlow struct {
	dex.FlowDefaults
	services *Services
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openStudy{}),
		dex.DefineStep(admitPanel{services: f.services}),
		dex.DefineStep(watchPanel{services: f.services}),
		dex.DefineStep(collectStudy{}),
		dex.DefineStep(stopStudyPanel{services: f.services}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{studyState, questionnaire},
		Channels:   []dex.ChannelDef{panelEvents},
	}
}

func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}

func (*StudyFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:study_state value-type:json editable:false description:"Panel progress and study report"
func (*StudyFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := studyState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study_state": state}}, nil
}

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Schedule a fieldwork admission for every requested panel."
type openStudy struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (openStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := studyState.Get(ctx)
	if err != nil {
		return nil, err
	}
	moves := make([]dex.StepMovement, 0, len(state.Panels)+1)
	for index := range state.Panels {
		moves = append(moves, dex.MovementOf(admitPanel{}, index))
	}
	moves = append(moves, dex.MovementOf(collectStudy{}, nil))
	return dex.GoToMany(moves...), nil
}

// dex:group group-id:admission group-label:"Admit panels"
// dex:explanation text:"Reserve new fieldwork or join an active attempt with matching details."
type admitPanel struct {
	dex.StepDefaultsNoWaitFor[int]
	services *Services
}

func (admitPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 45 * time.Second}
}

func (s admitPanel) Execute(ctx dex.Context, index int) (*dex.StepDecision, error) {
	state, err := studyState.Get(ctx)
	if err != nil {
		return nil, err
	}
	form, err := questionnaire.Get(ctx)
	if err != nil {
		return nil, err
	}
	panel := state.Panels[index]
	result, err := s.services.startFieldwork(ctx, FieldworkRequest{
		Number: panel.FieldworkNumber, PanelID: panel.PanelID, Questionnaire: form,
	}, stableID("study-panel", ctx.FlowID(), ctx.RunID(), panel.FieldworkNumber))
	if err != nil {
		return nil, err
	}
	if result.Status == "different_request" {
		if err := panelEvents.Publish(ctx, panelEvent{Index: index, Admission: "not_admitted"}); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	if err := panelEvents.Publish(ctx, panelEvent{Index: index, Admission: "admitted", AttemptID: result.Attempt.ID}); err != nil {
		return nil, err
	}
	return dex.GoTo(watchPanel{}, watchedPanel{Index: index, Attempt: result.Attempt}), nil
}

// dex:group group-id:watch group-label:"Watch admitted fieldwork"
// dex:explanation text:"Reconcile the exact admitted attempt with Dex and publish its terminal outcome."
type watchPanel struct {
	dex.StepDefaults
	services *Services
}

func (watchPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 20 * time.Second}
}

func (watchPanel) WaitFor(ctx dex.Context, _ watchedPanel) (*dex.Wait, error) {
	return dex.Until(dex.Timer(pollInterval(time.Since(ctx.FlowStartedAt())))), nil
}

func (s watchPanel) Execute(ctx dex.Context, input watchedPanel) (*dex.StepDecision, error) {
	outcome, _, ended, err := s.services.attemptStatus(ctx, input.Attempt)
	if err != nil {
		return nil, err
	}
	if !ended {
		return dex.GoTo(watchPanel{}, input), nil
	}
	if err := panelEvents.Publish(ctx, panelEvent{Index: input.Index, AttemptID: input.Attempt.ID, Outcome: &outcome}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:results group-label:"Collect outcomes"
// dex:explanation text:"Apply panel events, determine the study cutoff, and publish a final report after cleanup."
type collectStudy struct{ dex.StepDefaults }

func (collectStudy) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(panelEvents.AtLeast(1)), nil
}

func (collectStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := studyState.Get(ctx)
	if err != nil {
		return nil, err
	}
	events, err := panelEvents.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	for _, event := range events {
		panel := &state.Panels[event.Index]
		if event.Admission != "" && panel.Admission == "pending" {
			panel.Admission = event.Admission
			panel.AttemptID = event.AttemptID
		}
		if event.Outcome != nil && panel.AttemptID == event.AttemptID && panel.Outcome == nil {
			panel.Outcome = event.Outcome
		}
	}
	var pending, remaining, ended int
	for _, panel := range state.Panels {
		switch {
		case panel.Admission == "pending":
			pending++
		case panel.Outcome != nil:
			ended++
		case panel.Admission == "admitted":
			remaining++
		}
	}
	if pending == 0 && remaining == 0 {
		report := buildReport(state)
		state.Phase, state.Report = "closed", &report
		if err := studyState.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.ForceComplete(report), nil
	}
	if pending == 0 && state.Phase == "admitting" {
		state.Phase = "running"
	}
	if state.Kind == "quick" && ended >= (len(state.Panels)+1)/2 {
		state.Phase = "stopping"
		moves := make([]dex.StepMovement, 0, remaining+1)
		for i := range state.Panels {
			panel := &state.Panels[i]
			if panel.Admission == "admitted" && panel.Outcome == nil && !panel.StopAtCutoff {
				panel.StopAtCutoff = true
				moves = append(moves, dex.MovementOf(stopStudyPanel{}, Attempt{Number: panel.FieldworkNumber, ID: panel.AttemptID}))
			}
		}
		if len(moves) > 0 {
			if err := studyState.Set(ctx, state); err != nil {
				return nil, err
			}
			moves = append(moves, dex.MovementOf(collectStudy{}, nil))
			return dex.GoToMany(moves...), nil
		}
	}
	if err := studyState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(collectStudy{}, nil), nil
}

func buildReport(state StudyState) Report {
	report := Report{
		Number: state.Number, Kind: state.Kind,
		Ended: []EndedPanel{}, Stopped: []string{}, NotAdmitted: []StudyPanel{},
	}
	for _, panel := range state.Panels {
		if panel.Admission == "not_admitted" {
			report.NotAdmitted = append(report.NotAdmitted, panel.StudyPanel)
			continue
		}
		outcome := *panel.Outcome
		if state.Kind == "quick" && panel.StopAtCutoff && outcome.Status == "stopped" {
			report.Stopped = append(report.Stopped, panel.FieldworkNumber)
			continue
		}
		if state.Kind == "full" && outcome.Status != "completed" && outcome.Status != "failed" {
			if outcome.Reason == "" {
				outcome.Reason = outcome.Status
			}
			outcome.Status = "failed"
		}
		report.Ended = append(report.Ended, EndedPanel{StudyPanel: panel.StudyPanel, Outcome: outcome})
	}
	return report
}

// dex:group group-id:cleanup group-label:"Stop outstanding panels"
// dex:explanation text:"Request cleanup for an outstanding attempt from the quick study's cutoff."
type stopStudyPanel struct {
	dex.StepDefaultsNoWaitFor[Attempt]
	services *Services
}

func (stopStudyPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 20 * time.Second}
}

func (s stopStudyPanel) Execute(ctx dex.Context, attempt Attempt) (*dex.StepDecision, error) {
	if err := s.services.requestAttemptStop(ctx, attempt, "quick_study:"+ctx.FlowID()); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

func (s *Services) StartStudy(ctx context.Context, request StudyRequest) (string, error) {
	if err := request.normalize(); err != nil {
		return "", err
	}
	input, err := json.Marshal(request)
	if err != nil {
		return "", err
	}
	state := StudyState{Number: request.Number, Kind: request.Kind, Phase: "admitting"}
	for _, panel := range request.Panels {
		state.Panels = append(state.Panels, panelProgress{StudyPanel: panel, Admission: "pending"})
	}
	initialState, err := dex.InitialAttribute(studyState, state)
	if err != nil {
		return "", err
	}
	initialQuestionnaire, err := dex.InitialAttribute(questionnaire, request.Questionnaire)
	if err != nil {
		return "", err
	}
	return s.Client.StartFlow(ctx, s.study, studyID(request.Number), nil,
		startOptions(stableID("study", string(input)), initialState, initialQuestionnaire))
}

func (s *Services) ReadStudy(ctx context.Context, number string) (StudyState, error) {
	id := studyID(number)
	info, err := s.Client.DescribeFlow(ctx, id)
	if err != nil {
		return StudyState{}, err
	}
	var state StudyState
	_, err = s.Client.GetAttributes(ctx, id, dex.ReadAttribute(studyState, &state))
	state.RunID, state.DexStatus = info.RunID, info.Status.String()
	return state, err
}
