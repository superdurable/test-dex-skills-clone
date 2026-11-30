package claims

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	claimState     = dex.DefineAttribute[State]("expense-claim-state")
	decisionSignal = dex.DefineChannel[bool]("expense-decision-recorded")
)

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *Payroll
}

func NewFlow(payroll *Payroll) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{claimState},
		Channels:   []dex.ChannelDef{decisionSignal},
	}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(reviewClaim{}),
		dex.DefineStep(awaitFinance{}),
		dex.DefineStep(reimburse{payroll: flow.payroll}),
		dex.DefineStep(waitToRetryPayroll{}),
		dex.DefineStep(recordPayment{}),
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitDecision, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(claimState)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ExpenseClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, request DecisionRequest) (*dex.RPCResult[DecisionResult], error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if err := request.Decision.Validate(); err != nil {
		return nil, err
	}
	state = state.At(time.Now())
	if request.Actor == "" || request.Actor != state.Assignee(request.Role) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "actor_not_assigned"}}, nil
	}
	if request.Role != state.pendingRole() {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{
			Reason: "decision_no_longer_eligible", Status: state.Status,
		}}, nil
	}

	state.Decision = &request
	state.Status = Approved
	if request.Outcome == Reject {
		state.Status = Rejected
	}
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	if err := decisionSignal.Publish(ctx, true); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true, Status: state.Status}}, nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Route an automatic approval, a manager decision, or an expired manager review."
type reviewClaim struct{ dex.StepDefaults }

func (reviewClaim) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.ManagerDeadline == nil {
		return dex.SkipWaitImmediately(), nil
	}
	remaining := max(0, time.Until(*state.ManagerDeadline))
	return dex.AnyOf(decisionSignal.ForOne(),
		dex.Timer(remaining, dex.WithConditionID("manager-deadline"))), nil
}

func (reviewClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(claimState)},
	}
}

func (reviewClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch state.Status {
	case Approved:
		return dex.GoTo(reimburse{}, nil), nil
	case Rejected:
		return dex.DeadEnd(), nil
	case AwaitingManager:
		if !ctx.HasTimerFired() {
			return nil, errors.New("manager review woke without a decision or a fired timer")
		}
		state.Status = AwaitingFinance
		if err := claimState.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinance{}, nil), nil
	default:
		return nil, errors.New("unexpected claim state during manager review")
	}
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for the finance director to approve or reject the escalated claim."
type awaitFinance struct{ dex.StepDefaults }

func (awaitFinance) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(decisionSignal.ForOne()), nil
}

func (awaitFinance) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch state.Status {
	case Approved:
		return dex.GoTo(reimburse{}, nil), nil
	case Rejected:
		return dex.DeadEnd(), nil
	default:
		return nil, errors.New("finance review woke without a decision")
	}
}

// dex:group group-id:payroll group-label:"Reimbursement"
// dex:explanation text:"Send the approved reimbursement to payroll using the claim's stable payment reference."
type reimburse struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	payroll *Payroll
}

func (reimburse) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 25 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: time.Second,
			MaximumInterval: time.Minute,
			TotalDuration:   24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(waitToRetryPayroll{}, nil),
	}
}

func (step reimburse) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	number, err := step.payroll.Pay(ctx, FlowID(state.Number), state.Claim)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordPayment{}, number), nil
}

// dex:group group-id:payroll group-label:"Reimbursement"
// dex:explanation text:"Pause durably before opening another payroll retry window."
type waitToRetryPayroll struct{ dex.StepDefaults }

func (waitToRetryPayroll) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(dex.Timer(time.Minute)), nil
}

func (waitToRetryPayroll) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GoTo(reimburse{}, nil), nil
}

// dex:group group-id:payroll group-label:"Reimbursement"
// dex:explanation text:"Record the payroll receipt and finish processing the paid claim."
type recordPayment struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (recordPayment) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(claimState)},
	}
}

func (recordPayment) Execute(ctx dex.Context, number string) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Status = Paid
	state.PaymentNumber = number
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
