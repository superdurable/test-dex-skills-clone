package expense

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	claimReview   = dex.DefineAttribute[Review]("claim-review", dex.WritesRequireLock())
	payrollNumber = dex.DefineAttribute[string]("payroll-payment-number")
)

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *Payroll
}

func NewFlow(payroll *Payroll) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{claimReview, payrollNumber}}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(ManageReview{}),
		dex.DefineStep(ReimburseExpense{payroll: flow.payroll}),
		dex.DefineStep(ResumeReimbursement{}),
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitDecision, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(claimReview)},
			Timeout:        10 * time.Second,
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ExpenseClaimFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ExpenseClaimFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

type decisionInput struct {
	Decision
	Actor string `json:"actor"`
}

type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

const (
	DecisionForbidden = "actor_is_not_the_claims_approver_for_this_role"
	DecisionFinal     = "claim_already_decided"
	DecisionWrongTurn = "role_is_not_currently_eligible"
)

func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, input decisionInput) (*dex.RPCResult[DecisionResult], error) {
	if err := input.Decision.Validate(); err != nil {
		return nil, err
	}
	review, err := claimReview.Get(ctx)
	if err != nil {
		return nil, err
	}
	result := &dex.RPCResult[DecisionResult]{}
	if (input.Role == Manager && input.Actor != review.Manager) ||
		(input.Role == FinanceDirector && input.Actor != review.FinanceDirectorID) {
		result.Output.Reason = DecisionForbidden
		return result, nil
	}

	now := time.Now().UTC()
	status := review.statusAt(now)
	if status == Approved || status == Rejected {
		result.Output.Reason = DecisionFinal
		return result, nil
	}
	if (status == AwaitingManager && input.Role != Manager) ||
		(status == AwaitingDirector && input.Role != FinanceDirector) {
		result.Output.Reason = DecisionWrongTurn
		return result, nil
	}

	review.Decision = &RecordedDecision{Decision: input.Decision, Actor: input.Actor, DecidedAt: now}
	review.Status = Rejected
	if input.Outcome == Approve {
		review.Status = Approved
		result.NextSteps = []dex.StepMovement{dex.MovementOf(ReimburseExpense{}, nil)}
	}
	if err := claimReview.Set(ctx, review); err != nil {
		return nil, err
	}
	result.Output.Accepted = true
	return result.CancelSteps(ManageReview{}), nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Send automatic approvals to payroll and move unanswered claims to the finance director after the manager deadline."
type ManageReview struct {
	dex.StepDefaults
}

func (ManageReview) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(claimReview)},
		ExecuteDurability:     dex.StepDurabilitySync,
	}
}

func (ManageReview) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	review, err := claimReview.Get(ctx)
	if err != nil {
		return nil, err
	}
	if review.Status == AwaitingManager {
		if remaining := time.Until(*review.ManagerDeadline); remaining > 0 {
			return dex.Until(dex.Timer(remaining, dex.WithConditionID("manager-deadline"))), nil
		}
	}
	return dex.SkipWaitImmediately(), nil
}

func (ManageReview) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	review, err := claimReview.Get(ctx)
	if err != nil {
		return nil, err
	}
	if review.Status == Approved && review.Decision == nil {
		return dex.GoTo(ReimburseExpense{}, nil), nil
	}
	if review.Status == AwaitingManager {
		review.Status = AwaitingDirector
		if err := claimReview.Set(ctx, review); err != nil {
			return nil, err
		}
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Reimburse the approved expense using the claim's stable payroll reference and store its payment number."
type ReimburseExpense struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	payroll *Payroll
}

func (ReimburseExpense) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteDurability:    dex.StepDurabilitySync,
		ExecuteMethodTimeout: 20 * time.Second,
		HeartbeatTimeout:     20 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    5 * time.Minute,
			TotalDuration:      24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ResumeReimbursement{}, nil),
	}
}

func (step ReimburseExpense) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	review, err := claimReview.Get(ctx)
	if err != nil {
		return nil, err
	}
	number, err := step.payroll.pay(ctx, review.Claim, ctx.FlowID())
	if err != nil {
		return nil, err
	}
	if err := payrollNumber.Set(ctx, number); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:payroll group-label:"Payroll"
// dex:explanation text:"Wait before starting another payroll retry window after the previous window expires."
type ResumeReimbursement struct {
	dex.StepDefaults
}

func (ResumeReimbursement) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(dex.Timer(5 * time.Minute)), nil
}

func (ResumeReimbursement) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GoTo(ReimburseExpense{}, nil), nil
}
