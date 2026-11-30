package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Study struct {
	Number        string   `json:"number"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}
type Fieldwork struct {
	Number        string `json:"number"`
	Panel         string `json:"panel"`
	Questionnaire string `json:"questionnaire"`
	StudyID       string `json:"studyId,omitempty"`
}
type Outcome struct {
	Number string `json:"number"`
	Panel  string `json:"panel"`
	Status string `json:"status"`
	Count  int    `json:"count"`
}
type Report struct {
	Study    Study     `json:"study"`
	Outcomes []Outcome `json:"outcomes"`
	Stopping bool      `json:"stopping"`
	Complete bool      `json:"complete"`
}

var report = dex.DefineAttribute[Report]("study-report")
var fieldworkState = dex.DefineAttribute[Outcome]("fieldwork-outcome")
var fieldworkInput = dex.DefineAttribute[Fieldwork]("fieldwork-input")
var results = dex.DefineChannel[Outcome]("results")
var stop = dex.DefineChannel[dex.None]("stop")
var retry = dex.DefineChannel[dex.None]("retry")

type clientProvider func() *dex.Client

type StudyFlow struct {
	dex.FlowDefaults
	client clientProvider
}

func (f *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(startStudy{client: f.client}), dex.DefineStep(awaitResults{client: f.client})}
}
func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{report}, Channels: []dex.ChannelDef{results}}
}
func (f *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.RecordFieldwork, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*StudyFlow) RecordFieldwork(ctx dex.Context, outcome Outcome) (*dex.RPCResult[dex.None], error) {
	if err := results.Publish(ctx, outcome); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Starts an independently tracked fieldwork job for each panel."
type startStudy struct {
	dex.StepDefaultsNoWaitFor[Study]
	client clientProvider
}

func (s startStudy) Execute(ctx dex.Context, study Study) (*dex.StepDecision, error) {
	if study.Number == "" || study.Questionnaire == "" || (study.Kind != "full" && study.Kind != "quick") || len(study.Panels) < 2 || len(study.Panels) > 500 {
		return dex.ForceFail("invalid study"), nil
	}
	seen := map[string]bool{}
	for _, p := range study.Panels {
		if p == "" || seen[p] {
			return dex.ForceFail("panels must be nonempty and distinct"), nil
		}
		seen[p] = true
	}
	for i, p := range study.Panels {
		n := fmt.Sprintf("%s-%03d", study.Number, i+1)
		input := Fieldwork{n, p, study.Questionnaire, ctx.FlowID()}
		request := ctx.FlowID() + "/" + n
		timeout := 30 * 24 * time.Hour
		initial, err := dex.InitialAttribute(fieldworkInput, input)
		if err != nil {
			return nil, err
		}
		call, cancel := context.WithTimeout(ctx, 30*time.Second)
		_, err = s.client().StartFlow(call, &FieldworkFlow{client: s.client}, "fieldwork-"+n, input, dex.StartFlowOptions{RequestID: &request, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow, Timeout: &timeout, Attributes: []dex.InitialAttributeDef{initial}})
		cancel()
		if err != nil {
			return nil, err
		}
	}
	if err := report.Set(ctx, Report{Study: study, Outcomes: []Outcome{}}); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitResults{}, nil), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Collects outcomes and stops remaining fieldwork once the quick study reaches its threshold."
type awaitResults struct {
	dex.StepDefaults
	client clientProvider
}

func (awaitResults) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(results.AtLeast(1)), nil
}
func (s awaitResults) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	r, err := report.Get(ctx)
	if err != nil {
		return nil, err
	}
	batch, err := results.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	for _, item := range batch {
		found := false
		for _, old := range r.Outcomes {
			if old.Number == item.Number {
				found = true
				break
			}
		}
		if !found {
			r.Outcomes = append(r.Outcomes, item)
		}
	}
	if r.Study.Kind == "quick" && !r.Stopping && len(r.Outcomes) >= (len(r.Study.Panels)+1)/2 {
		r.Stopping = true
		for i := range r.Study.Panels {
			n := fmt.Sprintf("%s-%03d", r.Study.Number, i+1)
			found := false
			for _, o := range r.Outcomes {
				if o.Number == n {
					found = true
					break
				}
			}
			if found {
				continue
			}
			call, cancel := context.WithTimeout(ctx, 30*time.Second)
			err := s.client().InvokeRPC(call, "fieldwork-"+n, (&FieldworkFlow{}).StopFieldwork, nil, nil)
			cancel()
			var inactive *dex.FlowNotActiveOrNotFoundError
			var closing *dex.FlowClosingError
			if err != nil && !errors.As(err, &inactive) && !errors.As(err, &closing) {
				return nil, err
			}
		}
	}
	if len(r.Outcomes) == len(r.Study.Panels) {
		r.Complete = true
		if err := report.Set(ctx, r); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(nil), nil
	}
	if err := report.Set(ctx, r); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitResults{}, nil), nil
}

type FieldworkFlow struct {
	dex.FlowDefaults
	client clientProvider
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(runFieldwork{client: f.client}), dex.DefineStep(waitFieldwork{client: f.client}), dex.DefineStep(finishFieldwork{client: f.client})}
}
func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{fieldworkState, fieldworkInput}, Channels: []dex.ChannelDef{stop, retry}}
}
func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.StopFieldwork, nil), dex.DefineRPC(f.RetryFieldwork, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*FieldworkFlow) StopFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := stop.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*FieldworkFlow) RetryFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := retry.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (f *FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	input, err := fieldworkInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(finishFieldwork{}, Outcome{Number: input.Number, Panel: input.Panel, Status: "failed"}), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Records the fieldwork and requests the panel response count."
type runFieldwork struct {
	dex.StepDefaultsNoWaitFor[Fieldwork]
	client clientProvider
}

func (s runFieldwork) Execute(ctx dex.Context, input Fieldwork) (*dex.StepDecision, error) {
	if err := fieldworkInput.Set(ctx, input); err != nil {
		return nil, err
	}
	return dex.GoTo(waitFieldwork{}, nil), nil
}
func panelCount(panel string, _ string) (int, error) {
	if strings.HasPrefix(panel, "fail") {
		return 0, fmt.Errorf("panel service returned a fixed failure")
	}
	return 42, nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Accepts an operator stop or retry while fieldwork is waiting."
type waitFieldwork struct {
	dex.StepDefaults
	client clientProvider
}

func (waitFieldwork) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	input, err := fieldworkInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	delay := time.Duration(5+int(input.Panel[0])%5) * time.Second
	return dex.AnyOf(stop.ForOne(), retry.ForOne(), dex.Timer(delay)), nil
}
func (s waitFieldwork) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := fieldworkInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	if ctx.HasTimerFired() {
		count, serviceErr := panelCount(input.Panel, input.Questionnaire)
		status := "completed"
		if serviceErr != nil {
			status = "failed"
		}
		return dex.GoTo(finishFieldwork{}, Outcome{Number: input.Number, Panel: input.Panel, Status: status, Count: count}), nil
	}
	stopped, err := stop.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(stopped) > 0 {
		return dex.GoTo(finishFieldwork{}, Outcome{Number: input.Number, Panel: input.Panel, Status: "stopped"}), nil
	}
	return dex.GoTo(runFieldwork{}, input), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Stores the terminal result and informs the study."
type finishFieldwork struct {
	dex.StepDefaultsNoWaitFor[Outcome]
	client clientProvider
}

func (s finishFieldwork) Execute(ctx dex.Context, outcome Outcome) (*dex.StepDecision, error) {
	input, err := fieldworkInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	if input.StudyID != "" {
		call, cancel := context.WithTimeout(ctx, 30*time.Second)
		request := ctx.FlowID() + "/outcome"
		err = s.client().InvokeRPCWithOptions(call, input.StudyID, (&StudyFlow{}).RecordFieldwork, outcome, nil, dex.RPCInvokeOptions{RequestID: &request})
		cancel()
		if err != nil {
			return nil, err
		}
	}
	if err := fieldworkState.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(outcome), nil
}

func (*StudyFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*StudyFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*FieldworkFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*FieldworkFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
