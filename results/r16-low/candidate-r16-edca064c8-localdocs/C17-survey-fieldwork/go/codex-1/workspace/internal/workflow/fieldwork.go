package workflow

import (
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"survey/internal/panel"
)

const fieldworkLimit = 30 * 24 * time.Hour

type FieldworkRequest struct {
	Number        string `json:"fieldwork_number"`
	PanelID       string `json:"panel_id"`
	Questionnaire string `json:"questionnaire"`
}

func (r FieldworkRequest) validate() error {
	if err := validateIdentifier("fieldwork_number", r.Number); err != nil {
		return err
	}
	if err := validateIdentifier("panel_id", r.PanelID); err != nil {
		return err
	}
	return validateQuestionnaire(r.Questionnaire)
}

type Outcome struct {
	Status        string `json:"status"`
	ResponseCount *int   `json:"response_count,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

type stopCommand struct {
	Reason string `json:"reason"`
}

var (
	fieldworkOutcome = dex.DefineAttribute[Outcome]("fieldwork_outcome")
	fieldworkStops   = dex.DefineChannel[stopCommand]("fieldwork_stops")
)

type FieldworkFlow struct {
	dex.FlowDefaults
	panel *panel.Client
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openPanel{panel: f.panel}),
		dex.DefineStep(retryPanelStart{}),
		dex.DefineStep(checkPanel{panel: f.panel}),
		dex.DefineStep(resumePanelCheck{}),
		dex.DefineStep(stopPanel{panel: f.panel}),
		dex.DefineStep(retryPanelStop{}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{fieldworkOutcome},
		Channels:   []dex.ChannelDef{fieldworkStops},
	}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RequestStop, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*FieldworkFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:fieldwork_outcome value-type:json editable:false description:"Provider status and outcome"
func (*FieldworkFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	outcome, err := readOptional(ctx, fieldworkOutcome)
	if err != nil {
		return nil, err
	}
	var value any
	if outcome.Status != "" {
		value = outcome
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"fieldwork_outcome": value}}, nil
}

func (*FieldworkFlow) RequestStop(ctx dex.Context, command stopCommand) (*dex.RPCResult[dex.None], error) {
	if err := fieldworkStops.Publish(ctx, command); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	// The same execution path handles manual stops, study stops, and expiry.
	// Serializing provider calls keeps cleanup ahead of any later attempt.
	if err := fieldworkStops.Publish(ctx, stopCommand{Reason: "deadline"}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:opening group-label:"Open panel"
// dex:explanation text:"Start fieldwork using the stable Dex attempt identity as the provider reference."
type openPanel struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	panel *panel.Client
}

func (openPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 1},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryPanelStart{}, nil),
	}
}

func (s openPanel) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	if fieldworkStops.Size(ctx) > 0 || !time.Now().Before(ctx.FlowStartedAt().Add(fieldworkLimit)) {
		return dex.GoTo(retryPanelStart{}, request), nil
	}
	result, err := s.panel.Start(ctx, request.Number, request.PanelID, request.Questionnaire, ctx.FlowID())
	if err != nil {
		return nil, err
	}
	if result.Status == "running" {
		if err := fieldworkOutcome.Set(ctx, Outcome{Status: "running"}); err != nil {
			return nil, err
		}
		return dex.GoTo(checkPanel{}, request), nil
	}
	outcome := Outcome{Status: result.Status, ResponseCount: result.ResponseCount}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:opening group-label:"Open panel"
// dex:explanation text:"Retry an uncertain start or reconcile a stop that arrived before the start was confirmed."
type retryPanelStart struct{ dex.StepDefaults }

func (retryPanelStart) WaitFor(_ dex.Context, _ FieldworkRequest) (*dex.Wait, error) {
	return dex.AnyOf(fieldworkStops.AtLeast(1), dex.Timer(2*time.Second)), nil
}

func (retryPanelStart) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	reason, err := stopReason(ctx)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return dex.GoTo(stopPanel{}, panelStop{Request: request, Reason: reason, EnsureStart: true}), nil
	}
	return dex.GoTo(openPanel{}, request), nil
}

// dex:group group-id:monitor group-label:"Monitor fieldwork"
// dex:explanation text:"Check the panel's status or advance to cleanup when someone requests a stop."
type checkPanel struct {
	dex.StepDefaults
	panel *panel.Client
}

func (checkPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 1},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(resumePanelCheck{}, nil),
	}
}

func (checkPanel) WaitFor(ctx dex.Context, _ FieldworkRequest) (*dex.Wait, error) {
	return dex.AnyOf(fieldworkStops.AtLeast(1), dex.Timer(pollInterval(time.Since(ctx.FlowStartedAt())))), nil
}

func (s checkPanel) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	reason, err := stopReason(ctx)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return dex.GoTo(stopPanel{}, panelStop{Request: request, Reason: reason}), nil
	}
	result, err := s.panel.Status(ctx, request.Number)
	if err != nil {
		return nil, err
	}
	if result.Status == "running" {
		return dex.GoTo(checkPanel{}, request), nil
	}
	outcome := Outcome{Status: result.Status, ResponseCount: result.ResponseCount}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:monitor group-label:"Monitor fieldwork"
// dex:explanation text:"Resume the durable poll and keep accepting stops after a failed provider read."
type resumePanelCheck struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
}

func (resumePanelCheck) Execute(_ dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	return dex.GoTo(checkPanel{}, request), nil
}

func stopReason(ctx dex.Context) (string, error) {
	commands, err := fieldworkStops.GetConditionResults(ctx)
	if err != nil {
		return "", err
	}
	if len(commands) > 0 {
		return commands[0].Reason, nil
	}
	if !time.Now().Before(ctx.FlowStartedAt().Add(fieldworkLimit)) {
		return "deadline", nil
	}
	return "", nil
}

type panelStop struct {
	Request     FieldworkRequest `json:"request"`
	Reason      string           `json:"reason"`
	EnsureStart bool             `json:"ensure_start,omitempty"`
}

// dex:group group-id:cleanup group-label:"End fieldwork"
// dex:explanation text:"End payments and keep the provider's final outcome, including a finish that beat the stop."
type stopPanel struct {
	dex.StepDefaultsNoWaitFor[panelStop]
	panel *panel.Client
}

func (stopPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 35 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 1},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(retryPanelStop{}, nil),
	}
}

func (s stopPanel) Execute(ctx dex.Context, input panelStop) (*dex.StepDecision, error) {
	req := input.Request
	result, err := s.panel.Stop(ctx, req.Number)
	if err != nil {
		return nil, err
	}
	if input.EnsureStart {
		// A successful replay resolves a start whose result was lost. Re-read
		// status because a replay returns the original start response.
		if _, err := s.panel.Start(ctx, req.Number, req.PanelID, req.Questionnaire, ctx.FlowID()); err != nil {
			return nil, err
		}
		result, err = s.panel.Status(ctx, req.Number)
		if err != nil {
			return nil, err
		}
		if result.Status == "running" {
			input.EnsureStart = false
			return dex.GoTo(stopPanel{}, input), nil
		}
	}
	if result.Status == "running" {
		return nil, fmt.Errorf("panel service still reports %q running after stop", req.Number)
	}
	outcome := Outcome{Status: result.Status, ResponseCount: result.ResponseCount}
	if result.Status == "stopped" {
		outcome.Reason = input.Reason
		if input.Reason == "deadline" {
			outcome.Status = "timed_out"
		}
	}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:cleanup group-label:"End fieldwork"
// dex:explanation text:"Wait durably before retrying an unconfirmed stop."
type retryPanelStop struct{ dex.StepDefaults }

func (retryPanelStop) WaitFor(_ dex.Context, _ panelStop) (*dex.Wait, error) {
	return dex.Until(dex.Timer(2 * time.Second)), nil
}

func (retryPanelStop) Execute(_ dex.Context, input panelStop) (*dex.StepDecision, error) {
	return dex.GoTo(stopPanel{}, input), nil
}
