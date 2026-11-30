package budget

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Adjustment struct {
	Department string `json:"department"`
	Amount     int64  `json:"amount"`
	FailOpen   bool   `json:"failOpen"`
	Obsolete   bool   `json:"obsolete"`
	FailSave   bool   `json:"failSave"`
}
type RoundInput struct {
	InitialBalance int64        `json:"initialBalance"`
	Adjustments    []Adjustment `json:"adjustments"`
}
type Work struct {
	Adjustment Adjustment `json:"adjustment"`
	Started    int64      `json:"started"`
	Draft      int64      `json:"draft"`
	Revised    int64      `json:"revised"`
}
type Outcome struct {
	Department       string `json:"department"`
	Outcome          string `json:"outcome"`
	StartedAtMillis  int64  `json:"startedAtMillis"`
	FinishedAtMillis int64  `json:"finishedAtMillis"`
}
type Report struct {
	Outcomes     []Outcome `json:"outcomes"`
	FinalBalance int64     `json:"finalBalance"`
}

var Balance = dex.DefineAttribute[int64]("balance")
var FinalReport = dex.DefineAttribute[Report]("report")
var Token = dex.DefineChannel[string]("revision-token")
var Finished = dex.DefineChannel[Outcome]("adjustment-finished")
var retry = &dex.RetryPolicy{InitialInterval: time.Second, MaximumAttempts: 2}
var errFake = errors.New("simulated spreadsheet failure")

type BudgetRoundFlow struct{ dex.FlowDefaults }

func (*BudgetRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(StartRound{}), dex.DefineStep(CheckApproval{}), dex.DefineStep(EnterRevision{}), dex.DefineStep(OpenDraft{}), dex.DefineStep(ComputeRevision{}), dex.DefineStep(SaveRevision{}), dex.DefineStep(ReleaseFailed{}), dex.DefineStep(FinishRound{})}
}
func (*BudgetRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{Balance, FinalReport}, Channels: []dex.ChannelDef{Token, Finished}}
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start all department approval checks."
type StartRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (StartRound) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	if len(input.Adjustments) == 0 {
		report := Report{Outcomes: []Outcome{}, FinalBalance: input.InitialBalance}
		if err := FinalReport.Set(ctx, report); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(report), nil
	}
	if err := Balance.Set(ctx, input.InitialBalance); err != nil {
		return nil, err
	}
	if err := Token.Publish(ctx, "token"); err != nil {
		return nil, err
	}
	movements := make([]dex.StepMovement, 0, len(input.Adjustments)+1)
	for _, a := range input.Adjustments {
		movements = append(movements, dex.MovementOf(CheckApproval{}, Work{Adjustment: a}))
	}
	movements = append(movements, dex.MovementOf(FinishRound{}, len(input.Adjustments)))
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Check the department adjustment independently."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 12 * time.Hour, HeartbeatTimeout: 12 * time.Hour}
}
func (CheckApproval) Execute(_ dex.Context, w Work) (*dex.StepDecision, error) {
	if err := approvalService(w.Adjustment); err != nil {
		return nil, err
	}
	return dex.GoTo(EnterRevision{}, w), nil
}
func approvalService(Adjustment) error { return nil }

// dex:group group-id:revision-handoff group-label:"Revision handoff"
// dex:explanation text:"Wait for the exclusive spreadsheet revision token."
type EnterRevision struct{ dex.StepDefaults }

func (EnterRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (EnterRevision) WaitFor(dex.Context, Work) (*dex.Wait, error) {
	return dex.Until(Token.ForOne()), nil
}
func (EnterRevision) Execute(_ dex.Context, w Work) (*dex.StepDecision, error) {
	w.Started = time.Now().UnixMilli()
	return dex.GoTo(OpenDraft{}, w), nil
}

// dex:group group-id:open-draft group-label:"Open draft"
// dex:explanation text:"Open a draft from the last saved budget."
type OpenDraft struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (OpenDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (OpenDraft) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	balance, err := Balance.Get(ctx)
	if err != nil {
		return nil, err
	}
	draft, err := openDraft(w.Adjustment, balance)
	if err != nil {
		return nil, err
	}
	w.Draft = draft
	return dex.GoTo(ComputeRevision{}, w), nil
}
func openDraft(a Adjustment, balance int64) (int64, error) {
	if a.FailOpen {
		return 0, errFake
	}
	return balance, nil
}

// dex:group group-id:compute group-label:"Compute"
// dex:explanation text:"Compute revised figures or withdraw an obsolete adjustment."
type ComputeRevision struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (ComputeRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: time.Hour, HeartbeatTimeout: time.Hour, ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (ComputeRevision) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	revised, obsolete, err := compute(w.Adjustment, w.Draft)
	if err != nil {
		return nil, err
	}
	if obsolete {
		if err := leave(ctx, w, "withdrawn"); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	w.Revised = revised
	return dex.GoTo(SaveRevision{}, w), nil
}
func compute(a Adjustment, draft int64) (int64, bool, error) {
	return draft + a.Amount, a.Obsolete, nil
}

// dex:group group-id:save group-label:"Save"
// dex:explanation text:"Save the computed figures and release the revision token."
type SaveRevision struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (SaveRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteRetry: retry, ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseFailed{}, nil)}
}
func (SaveRevision) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	if err := save(w.Adjustment, w.Revised); err != nil {
		return nil, err
	}
	if err := Balance.Set(ctx, w.Revised); err != nil {
		return nil, err
	}
	if err := leave(ctx, w, "saved"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
func save(a Adjustment, _ int64) error {
	if a.FailSave {
		return errFake
	}
	return nil
}

// dex:group group-id:failure group-label:"Failure"
// dex:explanation text:"Record failure and release the revision token."
type ReleaseFailed struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (ReleaseFailed) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	if err := leave(ctx, w, "failed"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
func leave(ctx dex.Context, w Work, outcome string) error {
	finished := time.Now().UnixMilli()
	start := w.Started
	if start == 0 {
		start = finished
	}
	if err := Finished.Publish(ctx, Outcome{w.Adjustment.Department, outcome, start, finished}); err != nil {
		return err
	}
	return Token.Publish(ctx, "token")
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Collect all outcomes into the round report."
type FinishRound struct{ dex.StepDefaults }

func (FinishRound) WaitFor(_ dex.Context, n int) (*dex.Wait, error) {
	return dex.Until(Finished.ForN(n)), nil
}
func (FinishRound) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	outcomes, err := Finished.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	balance, err := Balance.Get(ctx)
	if err != nil {
		return nil, err
	}
	report := Report{outcomes, balance}
	if err := FinalReport.Set(ctx, report); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(report), nil
}

func (flow *BudgetRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(flow.GetDexSummary, nil), dex.DefineRPC(flow.GetDexDisplay, nil)}
}
func (*BudgetRoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:report value-type:json editable:false description:"Completed revision round report"
func (*BudgetRoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	report, err := FinalReport.Get(ctx)
	var value any
	if err != nil {
		var missing *dex.AttributeNotFoundError
		if !errors.As(err, &missing) {
			return nil, err
		}
	} else {
		value = report
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"report": value}}, nil
}
