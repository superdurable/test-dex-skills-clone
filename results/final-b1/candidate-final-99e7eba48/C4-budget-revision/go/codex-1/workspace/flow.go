package main

import (
	"errors"
	"github.com/superdurable/dex/sdk-go/dex"
	"time"
)

type Adjustment struct {
	Department string `json:"department"`
	Amount     int64  `json:"amount"`
	FailOpen   bool   `json:"failOpen"`
	Obsolete   bool   `json:"obsolete"`
	FailSave   bool   `json:"failSave"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	Revised    int64  `json:"revised,omitempty"`
}
type RoundInput struct {
	InitialBalance int64        `json:"initialBalance"`
	Adjustments    []Adjustment `json:"adjustments"`
}

type Outcome struct {
	Department string `json:"department"`
	Status     string `json:"status"`
	StartedAt  int64  `json:"startedAt"`
	FinishedAt int64  `json:"finishedAt"`
}

var token = dex.DefineChannel[string]("budget-token")
var finished = dex.DefineChannel[Outcome]("adjustment-finished")
var balance = dex.DefineAttribute[int64]("balance")
var report = dex.DefineAttribute[[]Outcome]("report")
var retry = &dex.RetryPolicy{InitialInterval: time.Second, MaximumAttempts: 2, TotalDuration: 25 * time.Hour}
var errFake = errors.New("simulated spreadsheet failure")

type BudgetRound struct{ dex.FlowDefaults }

func (*BudgetRound) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Channels: []dex.ChannelDef{token, finished}, Attributes: []dex.AttributeDef{report, balance}}
}
func (*BudgetRound) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(LaunchChecks{}), dex.DefineStep(CheckApproval{}), dex.DefineStep(RecordApprovalFailure{}), dex.DefineStep(EnterRevision{}), dex.DefineStep(OpenDraft{}), dex.DefineStep(ComputeFigures{}), dex.DefineStep(SaveSheet{}), dex.DefineStep(ReleaseFailed{}), dex.DefineStep(FinishRound{})}
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Start a check for every department and seed the exclusive revision token."
type LaunchChecks struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (LaunchChecks) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	items := input.Adjustments
	if err := balance.Set(ctx, input.InitialBalance); err != nil {
		return nil, err
	}
	if len(items) == 0 {
		if err := report.Set(ctx, []Outcome{}); err != nil {
			return nil, err
		}
		return dex.GracefulComplete([]Outcome{}), nil
	}
	if err := token.Publish(ctx, "budget"); err != nil {
		return nil, err
	}
	moves := make([]dex.StepMovement, 0, len(items)+1)
	for _, a := range items {
		moves = append(moves, dex.MovementOf(CheckApproval{}, a))
	}
	moves = append(moves, dex.MovementOf(FinishRound{}, len(items)))
	return dex.GoToMany(moves...), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Check a department adjustment independently of the other departments."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 4 * time.Hour, HeartbeatTimeout: 4 * time.Hour, ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(RecordApprovalFailure{}, nil)}
}
func (CheckApproval) Execute(_ dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if err := approve(a); err != nil {
		return nil, err
	}
	return dex.GoTo(EnterRevision{}, a), nil
}
func approve(Adjustment) error { return nil }

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Record an approval check that exhausted its retries."
type RecordApprovalFailure struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (RecordApprovalFailure) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if err := finished.Publish(ctx, Outcome{Department: a.Department, Status: "failed"}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:revision group-label:"Revision"
// dex:explanation text:"Wait for exclusive access to the shared revision."
type EnterRevision struct{ dex.StepDefaults }

func (EnterRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (EnterRevision) WaitFor(_ dex.Context, _ Adjustment) (*dex.Wait, error) {
	return dex.Until(token.ForOne()), nil
}
func (EnterRevision) Execute(_ dex.Context, a Adjustment) (*dex.StepDecision, error) {
	a.StartedAt = time.Now().UnixMilli()
	return dex.GoTo(OpenDraft{}, a), nil
}

// dex:group group-id:revision group-label:"Revision"
// dex:explanation text:"Open the shared spreadsheet draft."
type OpenDraft struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (OpenDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (OpenDraft) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {

	if err := openDraft(a); err != nil {
		return nil, err
	}
	return dex.GoTo(ComputeFigures{}, a), nil
}

// dex:group group-id:revision group-label:"Revision"
// dex:explanation text:"Compute the revised figures or withdraw an obsolete adjustment."
type ComputeFigures struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (ComputeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Minute, HeartbeatTimeout: 30 * time.Minute, ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (ComputeFigures) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if obsolete(a) {
		if err := leave(ctx, a, "withdrawn"); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	current, err := balance.Get(ctx)
	if err != nil {
		return nil, err
	}
	a.Revised = compute(current, a)
	return dex.GoTo(SaveSheet{}, a), nil
}

// dex:group group-id:revision group-label:"Revision"
// dex:explanation text:"Save the computed sheet and release the revision token."
type SaveSheet struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (SaveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (SaveSheet) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if err := saveDraft(a); err != nil {
		return nil, err
	}
	if err := balance.Set(ctx, a.Revised); err != nil {
		return nil, err
	}
	if err := leave(ctx, a, "saved"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:revision group-label:"Revision"
// dex:explanation text:"Record a failed revision and release its token."
type ReleaseFailed struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (ReleaseFailed) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if err := leave(ctx, a, "failed"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
func leave(ctx dex.Context, a Adjustment, status string) error {
	end := time.Now().UnixMilli()
	if a.StartedAt == 0 {
		a.StartedAt = end
	}
	if err := finished.Publish(ctx, Outcome{a.Department, status, a.StartedAt, end}); err != nil {
		return err
	}
	return token.Publish(ctx, "budget")
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Collect every department outcome into the finance report."
type FinishRound struct{ dex.StepDefaults }

func (FinishRound) WaitFor(_ dex.Context, n int) (*dex.Wait, error) {
	return dex.Until(finished.ForN(n)), nil
}
func (FinishRound) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	records, err := finished.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if err = report.Set(ctx, records); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(records), nil
}

func (flow *BudgetRound) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(flow.GetDexSummary, nil), dex.DefineRPC(flow.GetDexDisplay, nil)}
}
func (*BudgetRound) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:report value-type:array editable:false description:"Department outcomes"
func (*BudgetRound) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	records, err := report.Get(ctx)
	var missing *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &missing) {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"report": records}}, nil
}

// These deterministic functions stand in for the approval and spreadsheet services.
func openDraft(a Adjustment) error {
	if a.FailOpen {
		return errFake
	}
	return nil
}
func obsolete(a Adjustment) bool                { return a.Obsolete }
func compute(current int64, a Adjustment) int64 { return current + a.Amount }
func saveDraft(a Adjustment) error {
	if a.FailSave {
		return errFake
	}
	return nil
}
