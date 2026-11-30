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
	StudyID       string `json:"studyId"`
	Panel         string `json:"panel"`
	Questionnaire string `json:"questionnaire"`
}
type Outcome struct {
	Number string `json:"number"`
	Panel  string `json:"panel"`
	Status string `json:"status"`
	Count  int    `json:"count"`
}
type Report struct {
	Study    Study              `json:"study"`
	Outcomes map[string]Outcome `json:"outcomes"`
	Stopped  []string           `json:"stopped"`
	Closed   bool               `json:"closed"`
}

var fieldInput = dex.DefineAttribute[Fieldwork]("field-input")
var fieldOutcome = dex.DefineAttribute[Outcome]("field-outcome")
var fieldCommands = dex.DefineChannel[string]("field-commands")
var studyReport = dex.DefineAttribute[Report]("study-report")
var reports = dex.DefineChannel[Outcome]("field-reports")

type clientProvider func() *dex.Client

func fieldID(study, panel string) string {
	return fmt.Sprintf("field-%d-%s-%s", len(study), study, panel)
}
func startOptions(id string, timeout *time.Duration) dex.StartFlowOptions {
	return dex.StartFlowOptions{RequestID: &id, AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}, IDReusePolicy: dex.IDReuseDisallow, Timeout: timeout}
}
func validStudy(s Study) error {
	if s.Number == "" || s.Questionnaire == "" || (s.Kind != "full" && s.Kind != "quick") || len(s.Panels) < 2 || len(s.Panels) > 500 {
		return errors.New("invalid study: number, questionnaire, kind and 2 to 500 panels required")
	}
	seen := map[string]bool{}
	for _, p := range s.Panels {
		if p == "" || strings.Contains(p, "/") || seen[p] {
			return errors.New("panels must be nonempty, unique and contain no slash")
		}
		seen[p] = true
	}
	return nil
}

// The fixed panel service stands in for a provider call. It is idempotent and bounded.
func panelCount(ctx context.Context, f Fieldwork) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if strings.HasPrefix(f.Panel, "fail-") {
		return 0, errors.New("panel service failed")
	}
	return 100, nil
}

type FieldworkFlow struct {
	dex.FlowDefaults
	client clientProvider
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(RecordFieldwork{}), dex.DefineStep(AwaitFieldwork{}), dex.DefineStep(ReportFieldwork{client: f.client})}
}
func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{fieldInput, fieldOutcome}, Channels: []dex.ChannelDef{fieldCommands}}
}
func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.FinishFieldwork, nil), dex.DefineRPC(f.StopFieldwork, nil), dex.DefineRPC(f.RetryFieldwork, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*FieldworkFlow) FinishFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return command(ctx, "finish")
}
func (*FieldworkFlow) RetryFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return command(ctx, "finish")
}
func (*FieldworkFlow) StopFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return command(ctx, "stop")
}
func command(ctx dex.Context, v string) (*dex.RPCResult[dex.None], error) {
	if err := fieldCommands.Publish(ctx, v); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	f, err := fieldInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	o := Outcome{Number: f.Number, Panel: f.Panel, Status: "failed"}
	if err = fieldOutcome.Set(ctx, o); err != nil {
		return nil, err
	}
	return dex.GoTo(ReportFieldwork{}, o), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Records the fieldwork details."
type RecordFieldwork struct {
	dex.StepDefaultsNoWaitFor[Fieldwork]
}

func (RecordFieldwork) Execute(ctx dex.Context, f Fieldwork) (*dex.StepDecision, error) {
	if err := fieldInput.Set(ctx, f); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitFieldwork{}, f), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Waits for completion or a stop request."
type AwaitFieldwork struct{ dex.StepDefaults }

func (AwaitFieldwork) WaitFor(_ dex.Context, _ Fieldwork) (*dex.Wait, error) {
	return dex.Until(fieldCommands.ForOne()), nil
}
func (AwaitFieldwork) Execute(ctx dex.Context, f Fieldwork) (*dex.StepDecision, error) {
	cmds, err := fieldCommands.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	o := Outcome{Number: f.Number, Panel: f.Panel}
	if cmds[0] == "stop" {
		o.Status = "stopped"
	} else {
		call, cancel := context.WithTimeout(ctx, 10*time.Second)
		count, e := panelCount(call, f)
		cancel()
		if e != nil {
			o.Status = "failed"
		} else {
			o.Status = "completed"
			o.Count = count
		}
	}
	if err = fieldOutcome.Set(ctx, o); err != nil {
		return nil, err
	}
	return dex.GoTo(ReportFieldwork{}, o), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Delivers the committed fieldwork outcome to its study."
type ReportFieldwork struct {
	dex.StepDefaultsNoWaitFor[Outcome]
	client clientProvider
}

func (s ReportFieldwork) Execute(ctx dex.Context, o Outcome) (*dex.StepDecision, error) {
	f, err := fieldInput.Get(ctx)
	if err != nil {
		return nil, err
	}
	if f.StudyID != "" {
		id := "report:" + o.Number
		err = s.client().InvokeRPCWithOptions(ctx, f.StudyID, (&StudyFlow{}).RecordFieldworkOutcome, o, nil, dex.RPCInvokeOptions{RequestID: &id})
		var closed *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if err != nil && !errors.As(err, &closed) && !errors.As(err, &closing) {
			return nil, err
		}
	}
	return dex.GracefulComplete(o), nil
}

type StudyFlow struct {
	dex.FlowDefaults
	client clientProvider
}

func (s *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(LaunchPanels{client: s.client}), dex.DefineStep(CollectPanels{}), dex.DefineStep(CloseStudy{client: s.client})}
}
func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{studyReport}, Channels: []dex.ChannelDef{reports}}
}
func (s *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(s.RecordFieldworkOutcome, nil), dex.DefineRPC(s.GetDexSummary, nil), dex.DefineRPC(s.GetDexDisplay, nil)}
}
func (*StudyFlow) RecordFieldworkOutcome(ctx dex.Context, o Outcome) (*dex.RPCResult[dex.None], error) {
	if err := reports.Publish(ctx, o); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Starts independent fieldwork jobs for all panels."
type LaunchPanels struct {
	dex.StepDefaultsNoWaitFor[Study]
	client clientProvider
}

func (LaunchPanels) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: time.Hour, HeartbeatTimeout: 10 * time.Minute, ExecuteRetry: &dex.RetryPolicy{MaximumAttempts: 5, TotalDuration: 6 * time.Hour}}
}

func (s LaunchPanels) Execute(ctx dex.Context, study Study) (*dex.StepDecision, error) {
	if err := validStudy(study); err != nil {
		return dex.ForceFail(err.Error()), nil
	}
	r := Report{Study: study, Outcomes: map[string]Outcome{}}
	if err := studyReport.Set(ctx, r); err != nil {
		return nil, err
	}
	for _, p := range study.Panels {
		id := fieldID(study.Number, p)
		f := Fieldwork{Number: id, StudyID: ctx.FlowID(), Panel: p, Questionnaire: study.Questionnaire}
		timeout := 30 * 24 * time.Hour
		opts := startOptions("start:"+id, &timeout)
		a, err := dex.InitialAttribute(fieldInput, f)
		if err != nil {
			return nil, err
		}
		opts.Attributes = []dex.InitialAttributeDef{a}
		_, err = s.client().StartFlow(ctx, &FieldworkFlow{}, id, f, opts)
		if err != nil {
			return nil, err
		}
	}
	return dex.GoTo(CollectPanels{}, nil), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Collects fieldwork outcomes until the study threshold is reached."
type CollectPanels struct{ dex.StepDefaults }

func (CollectPanels) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(reports.AtLeast(1)), nil
}
func (CollectPanels) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	r, err := studyReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	oo, err := reports.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	for _, o := range oo {
		for _, p := range r.Study.Panels {
			if o.Number == fieldID(r.Study.Number, p) && o.Panel == p {
				r.Outcomes[o.Number] = o
				break
			}
		}
	}
	if err = studyReport.Set(ctx, r); err != nil {
		return nil, err
	}
	threshold := len(r.Study.Panels)
	if r.Study.Kind == "quick" {
		threshold = (threshold + 1) / 2
	}
	if len(r.Outcomes) >= threshold {
		return dex.GoTo(CloseStudy{}, nil), nil
	}
	return dex.GoTo(CollectPanels{}, nil), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Stops remaining fieldwork and records the final report."
type CloseStudy struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	client clientProvider
}

func (CloseStudy) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: time.Hour, HeartbeatTimeout: 10 * time.Minute, ExecuteRetry: &dex.RetryPolicy{MaximumAttempts: 5, TotalDuration: 6 * time.Hour}}
}

func (s CloseStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	r, err := studyReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	if r.Study.Kind == "quick" {
		for _, p := range r.Study.Panels {
			id := fieldID(r.Study.Number, p)
			if _, ok := r.Outcomes[id]; ok {
				continue
			}
			req := "stop:" + ctx.FlowID() + ":" + id
			err := s.client().InvokeRPCWithOptions(ctx, id, (&FieldworkFlow{}).StopFieldwork, nil, nil, dex.RPCInvokeOptions{RequestID: &req})
			var closed *dex.FlowNotActiveOrNotFoundError
			var closing *dex.FlowClosingError
			if err != nil && !errors.As(err, &closed) && !errors.As(err, &closing) {
				return nil, err
			}
			result, err := s.client().WaitForFlow(ctx, id, dex.WaitForFlowOptions{})
			if err != nil {
				return nil, err
			}
			var o Outcome
			_, err = s.client().GetAttributes(ctx, id, dex.ReadAttribute(fieldOutcome, &o))
			if err != nil {
				return nil, err
			}
			if o.Number == "" {
				return nil, fmt.Errorf("fieldwork %s ended without an outcome (%v)", id, result.Status)
			}
			if o.Status == "stopped" {
				r.Stopped = append(r.Stopped, id)
			} else {
				r.Outcomes[id] = o
			}
		}
	}
	r.Closed = true
	if err = studyReport.Set(ctx, r); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(r), nil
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
