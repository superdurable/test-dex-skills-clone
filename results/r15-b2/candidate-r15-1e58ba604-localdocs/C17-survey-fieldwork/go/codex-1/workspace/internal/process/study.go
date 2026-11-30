package process

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"surveys/internal/panel"
)

var (
	studyInput   = dex.DefineAttribute[StudyInput]("study-input")
	studyReport  = dex.DefineAttribute[Report]("study-report")
	studyCutoff  = dex.DefineAttribute[bool]("quick-cutoff")
	claimed      = dex.DefineChannelMap[panelClaim]("panel-claims")
	panelEnded   = dex.DefineChannel[PanelOutcome]("panel-ended")
	cleanupEnded = dex.DefineChannel[PanelOutcome]("panel-cleanup-ended")
)

type panelClaim struct {
	PanelID string `json:"panel_id"`
	Number  string `json:"fieldwork_number"`
	FlowID  string `json:"flow_id,omitempty"`
}

type StudyFlow struct {
	dex.FlowDefaults
	jobs *Jobs
}

func (flow *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(launchStudy{}),
		dex.DefineStep(launchFieldwork{jobs: flow.jobs}),
		dex.DefineStep(watchFieldwork{jobs: flow.jobs}),
		dex.DefineStep(collectOutcomes{}),
		dex.DefineStep(stopRemaining{jobs: flow.jobs}),
		dex.DefineStep(confirmFieldworkEnded{jobs: flow.jobs}),
		dex.DefineStep(publishQuickReport{}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{studyInput, studyCutoff, studyReport},
		Channels:   []dex.ChannelDef{claimed, panelEnded, cleanupEnded},
	}
}

func (flow *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*StudyFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*StudyFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:launch group-label:"Launch study"
// dex:explanation text:"Schedule independent fieldwork starts for every panel and open the completion wait."
type launchStudy struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (launchStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	study, err := studyInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	target := len(study.Panels)
	if study.Kind == "quick" {
		target = (target + 1) / 2
	}
	movements := make([]dex.StepMovement, 0, len(study.Panels)+1)
	movements = append(movements, dex.MovementOf(collectOutcomes{}, target))
	for _, id := range study.Panels {
		movements = append(movements, dex.MovementOf(launchFieldwork{}, id))
	}
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:launch group-label:"Launch study"
// dex:explanation text:"Start or claim the matching independently tracked fieldwork attempt for this panel."
type launchFieldwork struct {
	dex.StepDefaultsNoWaitFor[string]
	jobs *Jobs
}

func (step launchFieldwork) Execute(ctx dex.Context, id string) (*dex.StepDecision, error) {
	study, err := studyInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	job := FieldworkInput{
		Number: studyFieldworkNumber(study.Number, id), PanelID: id,
		Questionnaire: study.Questionnaire,
	}
	ref := panelClaim{PanelID: id, Number: job.Number}
	ref.FlowID, err = step.jobs.startAttempt(ctx, FieldworkAttempt{FieldworkInput: job, Attempt: 1})
	if err != nil && !errors.Is(err, ErrConflict) {
		return nil, err
	}
	if err := claimed.Publish(ctx, ref.Number, ref); err != nil {
		return nil, err
	}
	if ref.FlowID == "" {
		outcome := ref.outcome(FieldworkOutcome{
			Result: panel.Result{Status: panel.Failed}, Reason: "fieldwork_number_conflict",
		})
		if err := panelEnded.Publish(ctx, outcome); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(watchFieldwork{}, ref), nil
}

// dex:group group-id:watch group-label:"Watch fieldwork"
// dex:explanation text:"Read the claimed fieldwork Flow until it closes and publish its terminal outcome."
type watchFieldwork struct {
	dex.StepDefaults
	jobs *Jobs
}

func (watchFieldwork) WaitFor(ctx dex.Context, _ panelClaim) (*dex.Wait, error) {
	return dex.Until(dex.Timer(pollInterval(ctx, studyPoll, 5*time.Second))), nil
}

func (step watchFieldwork) Execute(ctx dex.Context, ref panelClaim) (*dex.StepDecision, error) {
	outcome, ended, err := step.jobs.terminalOutcome(ctx, ref.FlowID)
	if err != nil {
		return nil, err
	}
	if !ended {
		return dex.GoTo(watchFieldwork{}, ref), nil
	}
	if err := panelEnded.Publish(ctx, ref.outcome(outcome)); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

func (ref panelClaim) outcome(outcome FieldworkOutcome) PanelOutcome {
	return PanelOutcome{PanelID: ref.PanelID, FieldworkNumber: ref.Number, FieldworkOutcome: outcome}
}

// dex:group group-id:results group-label:"Collect panel outcomes"
// dex:explanation text:"Freeze the first required outcomes, then either publish the full report or stop the remaining attempts."
type collectOutcomes struct {
	dex.StepDefaults
}

func (collectOutcomes) WaitFor(_ dex.Context, count int) (*dex.Wait, error) {
	return dex.Until(panelEnded.ForN(count)), nil
}

func (collectOutcomes) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	study, err := studyInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	results, err := panelEnded.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if study.Kind == "full" {
		report, err := saveReport(ctx, study, results, nil)
		if err != nil {
			return nil, err
		}
		return dex.ForceComplete(report), nil
	}

	if err := studyCutoff.Set(ctx, true); err != nil {
		return nil, err
	}
	ended := make(map[string]bool, len(results))
	for _, result := range results {
		ended[result.PanelID] = true
	}
	movements := make([]dex.StepMovement, 0, len(study.Panels)-len(results)+1)
	for _, id := range study.Panels {
		if !ended[id] {
			movements = append(movements, dex.MovementOf(stopRemaining{}, studyFieldworkNumber(study.Number, id)))
		}
	}
	movements = append(movements, dex.MovementOf(publishQuickReport{}, results))
	return dex.GoToMany(movements...).CancelSteps(watchFieldwork{}), nil
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Send a durable stop request to the specific attempt claimed for this panel."
type stopRemaining struct {
	dex.StepDefaults
	jobs *Jobs
}

func (stopRemaining) WaitFor(_ dex.Context, number string) (*dex.Wait, error) {
	return dex.Until(claimed.ForOne(number)), nil
}

func (step stopRemaining) Execute(ctx dex.Context, number string) (*dex.StepDecision, error) {
	claims, err := claimed.GetConditionResults(ctx, number)
	if err != nil {
		return nil, err
	}
	if len(claims) != 1 {
		return nil, fmt.Errorf("expected one admission for fieldwork %s", number)
	}
	ref := claims[0]
	if ref.FlowID == "" {
		outcome := FieldworkOutcome{Result: panel.Result{Status: panel.Failed}, Reason: "fieldwork_number_conflict"}
		if err := cleanupEnded.Publish(ctx, ref.outcome(outcome)); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	if err := step.jobs.requestStop(ctx, ref.FlowID, "quick_study", "quick-stop-"+ctx.FlowID()); err != nil {
		return nil, err
	}
	return dex.GoTo(confirmFieldworkEnded{}, ref), nil
}

// dex:group group-id:cleanup group-label:"Stop remaining fieldwork"
// dex:explanation text:"Wait for fieldwork cleanup and record the provider's final outcome."
type confirmFieldworkEnded struct {
	dex.StepDefaults
	jobs *Jobs
}

func (confirmFieldworkEnded) WaitFor(_ dex.Context, _ panelClaim) (*dex.Wait, error) {
	return dex.Until(dex.Timer(studyPoll)), nil
}

func (step confirmFieldworkEnded) Execute(ctx dex.Context, ref panelClaim) (*dex.StepDecision, error) {
	outcome, ended, err := step.jobs.terminalOutcome(ctx, ref.FlowID)
	if err != nil {
		return nil, err
	}
	if !ended {
		return dex.GoTo(confirmFieldworkEnded{}, ref), nil
	}
	if err := cleanupEnded.Publish(ctx, ref.outcome(outcome)); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:report group-label:"Publish report"
// dex:explanation text:"Publish the quick study report after all stop requests have settled."
type publishQuickReport struct {
	dex.StepDefaults
}

func (publishQuickReport) WaitFor(ctx dex.Context, cutoff []PanelOutcome) (*dex.Wait, error) {
	study, err := studyInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	return dex.Until(cleanupEnded.ForN(len(study.Panels) - len(cutoff))), nil
}

func (publishQuickReport) Execute(ctx dex.Context, cutoff []PanelOutcome) (*dex.StepDecision, error) {
	study, err := studyInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	remainder, err := cleanupEnded.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	report, err := saveReport(ctx, study, cutoff, remainder)
	if err != nil {
		return nil, err
	}
	return dex.ForceComplete(report), nil
}

func saveReport(ctx dex.Context, study StudyInput, cutoff, remainder []PanelOutcome) (Report, error) {
	report := Report{
		StudyNumber: study.Number, Kind: study.Kind, Panels: []PanelOutcome{}, StoppedFieldwork: []string{},
	}
	byPanel := make(map[string]PanelOutcome, len(study.Panels))
	stopped := make(map[string]string)
	for _, result := range cutoff {
		if study.Kind == "full" && result.Status == panel.Stopped {
			result.Status = panel.Failed
		}
		byPanel[result.PanelID] = result
	}
	for _, result := range remainder {
		if result.Status == panel.Stopped {
			stopped[result.PanelID] = result.FieldworkNumber
		} else {
			byPanel[result.PanelID] = result
		}
	}
	for _, id := range study.Panels {
		if result, ok := byPanel[id]; ok {
			report.Panels = append(report.Panels, result)
		}
		if number, ok := stopped[id]; ok {
			report.StoppedFieldwork = append(report.StoppedFieldwork, number)
		}
	}
	return report, studyReport.Set(ctx, report)
}
