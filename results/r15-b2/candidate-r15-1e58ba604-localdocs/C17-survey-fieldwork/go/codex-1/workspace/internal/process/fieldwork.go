package process

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"surveys/internal/panel"
)

var (
	attemptIdentity = dex.DefineAttribute[FieldworkAttempt]("fieldwork-attempt")
	panelStarted    = dex.DefineAttribute[bool]("panel-started")
	stopReason      = dex.DefineAttribute[string]("stop-reason")
	attemptOutcome  = dex.DefineAttribute[FieldworkOutcome]("fieldwork-outcome")
)

type FieldworkFlow struct {
	dex.FlowDefaults
	panels *panel.Client
}

func (flow *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startPanel{panels: flow.panels}),
		dex.DefineStep(pollPanel{panels: flow.panels}),
		dex.DefineStep(recoverPanel{}),
		dex.DefineStep(stopPanel{panels: flow.panels}),
		dex.DefineStep(settlePanelStart{panels: flow.panels}),
		dex.DefineStep(confirmPanelStop{panels: flow.panels}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{
		attemptIdentity, panelStarted, stopReason, attemptOutcome,
	}}
}

func (flow *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.RequestStop, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(stopReason)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*FieldworkFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*FieldworkFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*FieldworkFlow) RequestStop(ctx dex.Context, reason string) (*dex.RPCResult[dex.None], error) {
	newStop, err := recordStop(ctx, reason)
	if err != nil || !newStop {
		return &dex.RPCResult[dex.None]{}, err
	}
	result := &dex.RPCResult[dex.None]{
		NextSteps: []dex.StepMovement{dex.MovementOf(stopPanel{}, nil)},
	}
	return result.CancelSteps(startPanel{}, pollPanel{}, recoverPanel{}), nil
}

func (*FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	newStop, err := recordStop(ctx, "deadline")
	if err != nil {
		return nil, err
	}
	if !newStop {
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(stopPanel{}, nil).CancelSteps(startPanel{}, pollPanel{}, recoverPanel{}), nil
}

func recordStop(ctx dex.Context, reason string) (bool, error) {
	_, err := stopReason.Get(ctx)
	if err == nil {
		return false, nil
	}
	var absent *dex.AttributeNotFoundError
	if !errors.As(err, &absent) {
		return false, err
	}
	return true, stopReason.Set(ctx, reason)
}

func startAtProvider(ctx dex.Context, panels *panel.Client, input FieldworkAttempt) error {
	_, err := panels.Start(ctx, panel.StartRequest{
		Reference:     ctx.FlowID(),
		Number:        input.Number,
		PanelID:       input.PanelID,
		Questionnaire: input.Questionnaire,
	})
	return err
}

func cleanupOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 25 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{TotalDuration: 30 * 24 * time.Hour},
	}
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Start or join fieldwork at the panel service using this attempt's fixed reference."
type startPanel struct {
	dex.StepDefaults
	panels *panel.Client
}

func (startPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{TotalDuration: 5 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recoverPanel{}, nil),
	}
}

func (startPanel) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	attempt, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	if attempt.Attempt == 1 {
		return dex.SkipWaitImmediately(), nil
	}
	// A provider stop is addressed by business number. Let calls from
	// the previous attempt drain before starting another one.
	return dex.Until(dex.Timer(retryStartDelay)), nil
}

func (step startPanel) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := startAtProvider(ctx, step.panels, input); err != nil {
		return nil, err
	}
	if err := panelStarted.Set(ctx, true); err != nil {
		return nil, err
	}
	return dex.GoTo(pollPanel{}, nil), nil
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Poll the panel service until fieldwork reaches a terminal status."
type pollPanel struct {
	dex.StepDefaults
	panels *panel.Client
}

func (pollPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		WaitForFailure:       dex.ProceedOnWaitForFailure,
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{TotalDuration: 5 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recoverPanel{}, nil),
	}
}

func (pollPanel) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(dex.Timer(pollInterval(ctx, providerPoll, 30*time.Second))), nil
}

func (step pollPanel) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	result, err := step.panels.Status(ctx, input.Number)
	if err != nil {
		return nil, err
	}
	if result.Status == panel.Running {
		return dex.GoTo(pollPanel{}, nil), nil
	}
	outcome := FieldworkOutcome{Result: result}
	if err := attemptOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Request cleanup when a provider start or status check exhausts its retries."
type recoverPanel struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (recoverPanel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(stopReason)}}
}

func (recoverPanel) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	newStop, err := recordStop(ctx, "provider_error")
	if err != nil {
		return nil, err
	}
	if !newStop {
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(stopPanel{}, nil), nil
}

// dex:group group-id:cleanup group-label:"Stop fieldwork"
// dex:explanation text:"Stop payments immediately and check whether the panel start needs reconciliation."
type stopPanel struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	panels *panel.Client
}

func (stopPanel) GetStepOptions() *dex.StepOptions { return cleanupOptions() }

func (step stopPanel) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	started, err := panelStarted.Get(ctx)
	var absent *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &absent) {
		return nil, err
	}
	result, err := step.panels.Stop(ctx, input.Number)
	if err != nil {
		return nil, err
	}
	if !started {
		return dex.GoTo(settlePanelStart{}, nil), nil
	}
	outcome, err := recordStoppedOutcome(ctx, step.panels, input.Number, result)
	if err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:cleanup group-label:"Stop fieldwork"
// dex:explanation text:"Settle the original start reference before permitting another attempt."
type settlePanelStart struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	panels *panel.Client
}

func (settlePanelStart) GetStepOptions() *dex.StepOptions { return cleanupOptions() }

func (step settlePanelStart) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := startAtProvider(ctx, step.panels, input); err != nil {
		return nil, err
	}
	return dex.GoTo(confirmPanelStop{}, nil), nil
}

// dex:group group-id:cleanup group-label:"Stop fieldwork"
// dex:explanation text:"Confirm that payments have ended after settling the panel start."
type confirmPanelStop struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	panels *panel.Client
}

func (confirmPanelStop) GetStepOptions() *dex.StepOptions { return cleanupOptions() }

func (step confirmPanelStop) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	input, err := attemptIdentity.Get(ctx)
	if err != nil {
		return nil, err
	}
	result, err := step.panels.Stop(ctx, input.Number)
	if err != nil {
		return nil, err
	}
	outcome, err := recordStoppedOutcome(ctx, step.panels, input.Number, result)
	if err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

func recordStoppedOutcome(ctx dex.Context, panels *panel.Client, number string, result panel.Result) (FieldworkOutcome, error) {
	if result.Status == panel.Completed && (result.ResponseCount == nil || *result.ResponseCount < 0) {
		final, err := panels.Status(ctx, number)
		if err != nil {
			return FieldworkOutcome{}, err
		}
		result = final
	}
	if result.Status == panel.Running {
		return FieldworkOutcome{}, fmt.Errorf("panel service still reports running after stop")
	}
	outcome := FieldworkOutcome{Result: result}
	if result.Status == panel.Stopped {
		reason, err := stopReason.Get(ctx)
		if err != nil {
			return FieldworkOutcome{}, err
		}
		outcome.Reason = reason
	}
	return outcome, attemptOutcome.Set(ctx, outcome)
}
