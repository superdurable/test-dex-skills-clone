package claims

import (
	"log/slog"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	claimDetails  = dex.DefineAttribute[claimRecord]("claim")
	review        = dex.DefineAttribute[reviewRecord]("review")
	paymentNumber = dex.DefineAttribute[string]("payroll-payment-number")
)

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *Payroll
}

func NewFlow(payroll *Payroll) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(routeClaim{}),
		dex.DefineStep(escalateToFinance{}),
		dex.DefineStep(closeRejectedClaim{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{claimDetails, review, paymentNumber}}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.DecideClaim, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(review)},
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

func (*ExpenseClaimFlow) DecideClaim(ctx dex.Context, request decisionRequest) (*dex.RPCResult[DecisionResult], error) {
	if err := request.Decision.Validate(); err != nil {
		return nil, err
	}
	claim, err := claimDetails.Get(ctx)
	if err != nil {
		return nil, err
	}
	if (request.Role == Manager && request.Actor != claim.Manager) ||
		(request.Role == FinanceDirector && request.Actor != claim.Director) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "actor is not authorized for this role"}}, nil
	}
	current, err := review.Get(ctx)
	if err != nil {
		return nil, err
	}
	status := current.statusAt(time.Now())
	if status != AwaitingManager && status != AwaitingDirector {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "claim already has a decision"}}, nil
	}
	if status == AwaitingDirector && request.Role == Manager {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "manager deadline has passed"}}, nil
	}
	if status == AwaitingManager && request.Role == FinanceDirector {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "claim is awaiting its manager"}}, nil
	}

	current.Decision = &request.Decision
	current.Status = Rejected
	if request.Outcome == Approve {
		current.Status = Approved
	}
	if err := review.Set(ctx, current); err != nil {
		return nil, err
	}
	if current.Status == Approved {
		return &dex.RPCResult[DecisionResult]{
			Output:         DecisionResult{Accepted: true},
			NextSteps:      []dex.StepMovement{dex.MovementOf(reimburseClaim{}, false)},
			CancelingSteps: []dex.StepSelector{routeClaim{}, escalateToFinance{}},
		}, nil
	}
	return &dex.RPCResult[DecisionResult]{
		Output:         DecisionResult{Accepted: true},
		NextSteps:      []dex.StepMovement{dex.MovementOf(closeRejectedClaim{}, nil)},
		CancelingSteps: []dex.StepSelector{routeClaim{}, escalateToFinance{}},
	}, nil
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Route an automatically approved claim to payroll or start the manager deadline."
type routeClaim struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (routeClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	claim, err := claimDetails.Get(ctx)
	if err != nil {
		return nil, err
	}
	if claim.AmountUSD <= autoApproveLimit {
		return dex.GoTo(reimburseClaim{}, false), nil
	}
	current, err := review.Get(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(escalateToFinance{}, *current.Deadline), nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Escalate a claim to the finance director when the manager deadline expires."
type escalateToFinance struct {
	dex.StepDefaults
}

func (escalateToFinance) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(review)}}
}

func (escalateToFinance) WaitFor(_ dex.Context, deadline time.Time) (*dex.Wait, error) {
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return dex.SkipWaitImmediately(), nil
	}
	// Dex timers use whole seconds. Round up to preserve the full window.
	delay := ((remaining + time.Second - 1) / time.Second) * time.Second
	return dex.Until(dex.Timer(delay, dex.WithConditionID("manager-deadline"))), nil
}

func (escalateToFinance) Execute(ctx dex.Context, _ time.Time) (*dex.StepDecision, error) {
	current, err := review.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Status == AwaitingManager {
		current.Status = AwaitingDirector
		if err := review.Set(ctx, current); err != nil {
			return nil, err
		}
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:rejection group-label:"Rejection"
// dex:explanation text:"Complete the Flow with the committed rejection."
type closeRejectedClaim struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (closeRejectedClaim) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.ForceComplete(nil), nil
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Reimburse the employee through payroll and record the payment number."
type reimburseClaim struct {
	dex.StepDefaults
	payroll *Payroll
}

func (reimburseClaim) WaitFor(_ dex.Context, retry bool) (*dex.Wait, error) {
	if retry {
		return dex.Until(dex.Timer(30*time.Second, dex.WithConditionID("payroll-retry"))), nil
	}
	return dex.SkipWaitImmediately(), nil
}

func (step reimburseClaim) Execute(ctx dex.Context, _ bool) (*dex.StepDecision, error) {
	claim, err := claimDetails.Get(ctx)
	if err != nil {
		return nil, err
	}
	number, err := step.payroll.Pay(ctx, ctx.FlowID(), claim.Claim)
	if err != nil {
		slog.Warn("payroll will be retried", "flow_id", ctx.FlowID(), "error", err)
		return dex.GoTo(reimburseClaim{}, true), nil
	}
	if err := paymentNumber.Set(ctx, number); err != nil {
		return nil, err
	}
	return dex.ForceComplete(nil), nil
}
