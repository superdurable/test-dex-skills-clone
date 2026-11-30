// Package claims implements employee expense claim approval and reimbursement
// as one durable Dex Flow per claim. The Flow ID is the claim number.
package claims

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// AutoApprovalLimitUSD is the highest amount approved without a human decision.
const AutoApprovalLimitUSD = 500

// ManagerDeadline is how long the manager has before the claim moves to the finance director.
const ManagerDeadline = 3 * 24 * time.Hour

// Roles of a decision maker.
const (
	RoleManager         = "manager"
	RoleFinanceDirector = "finance_director"
)

// Claim statuses visible to employees, managers, and the finance director.
const (
	StatusAwaitingManager         = "awaiting_manager_decision"
	StatusAwaitingFinanceDirector = "awaiting_finance_director_decision"
	StatusApproved                = "approved"
	StatusRejected                = "rejected"
	StatusPaid                    = "paid"
)

// Claim is the start input: business facts only. The Flow computes every status.
type Claim struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountUSD   int64  `json:"amountUsd"`
	Description string `json:"description"`
}

// Decision is a person's approve or reject request.
type Decision struct {
	Role     string `json:"role"`
	Actor    string `json:"actor"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}

// RecordedDecision is the one decision that counts for a stage.
type RecordedDecision struct {
	Role     string `json:"role"`
	Actor    string `json:"actor"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
	Auto     bool   `json:"auto,omitempty"`
}

// ClaimState is the durable record of a claim. One Attribute, so one lock serializes
// every decision, the escalation, and the payment record.
type ClaimState struct {
	Claim  Claim  `json:"claim"`
	Status string `json:"status"`
	// PendingDecider is who must decide now: "manager", "finance_director", or "" when nobody.
	PendingDecider string            `json:"pendingDecider"`
	Decision       *RecordedDecision `json:"decision,omitempty"`
	// Escalated is true once the manager's 3 days passed and the finance director owns the claim.
	Escalated bool `json:"escalated"`
	// PayrollReference is the idempotency reference sent to payroll.
	PayrollReference string `json:"payrollReference,omitempty"`
	PaymentNumber    string `json:"paymentNumber,omitempty"`
}

// DecisionResult tells the caller whether its decision was the one that counts.
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// PayrollService reimburses an employee. Calls with the same reference are one payment.
type PayrollService interface {
	Pay(ctx context.Context, reference string, employee string, amountUSD int64) (paymentNumber string, err error)
}

var (
	claimState        = dex.DefineAttribute[ClaimState]("claim-state")
	managerDecisions  = dex.DefineChannel[Decision]("manager-decisions")
	directorDecisions = dex.DefineChannel[Decision]("finance-director-decisions")
)

// ExpenseClaimFlow is one claim from submission to payment or rejection.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll PayrollService
}

// NewExpenseClaimFlow builds the Flow with its payroll dependency.
func NewExpenseClaimFlow(payroll PayrollService) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(evaluateClaim{}),
		dex.DefineStep(awaitManagerDecision{}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{claimState},
		Channels:   []dex.ChannelDef{managerDecisions, directorDecisions},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	locked := &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(claimState)}}
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitDecision, locked),
		dex.DefineRPC(flow.GetClaimState, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func lockState() []dex.AttributeLock { return []dex.AttributeLock{dex.LockAttribute(claimState)} }

// SubmitDecision records the first decision of the current stage and rejects every other one.
// The lock on the claim state serializes simultaneous callers.
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, decision Decision) (*dex.RPCResult[DecisionResult], error) {
	reject := func(reason string) (*dex.RPCResult[DecisionResult], error) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: reason}}, nil
	}
	state, err := claimState.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return reject("claim is not open for decisions yet")
	}
	if err != nil {
		return nil, err
	}
	if state.Decision != nil {
		return reject("claim was already decided by the " + state.Decision.Role)
	}
	if state.PendingDecider == "" {
		return reject("claim does not need a decision")
	}
	if decision.Role != state.PendingDecider {
		if state.PendingDecider == RoleFinanceDirector {
			return reject("claim moved to the finance director; only the finance director's decision counts")
		}
		return reject("claim is waiting for the " + state.PendingDecider)
	}
	if decision.Role == RoleManager && decision.Actor != state.Claim.Manager {
		return reject("only the employee's manager can decide this claim")
	}

	state.Decision = &RecordedDecision{Role: decision.Role, Actor: decision.Actor, Approved: decision.Approved, Comment: decision.Comment}
	state.PendingDecider = ""
	state.Status = StatusRejected
	if decision.Approved {
		state.Status = StatusApproved
	}
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	channel := managerDecisions
	if decision.Role == RoleFinanceDirector {
		channel = directorDecisions
	}
	if err := channel.Publish(ctx, decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}

// GetClaimState is a read-only view for employees, managers, and the finance director.
func (*ExpenseClaimFlow) GetClaimState(ctx dex.Context, _ dex.None) (*dex.RPCResult[ClaimState], error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[ClaimState]{Output: state}, nil
}

// GetDexSummary is the Dex Web list view; the claim state is shown in Display.
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim-state value-type:json editable:false description:"Claim, status, who must decide, decision, and payroll payment number"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := claimState.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"claim-state": nil}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"claim-state": state}}, nil
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Records the claim and approves it automatically when it is 500 USD or less."
type evaluateClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (evaluateClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

func (evaluateClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	state := ClaimState{Claim: claim}
	if claim.AmountUSD <= AutoApprovalLimitUSD {
		state.Status = StatusApproved
		state.Decision = &RecordedDecision{Role: "system", Approved: true, Auto: true, Comment: "auto-approved: 500 USD or less"}
		if err := claimState.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(reimburseClaim{}, claim), nil
	}
	state.Status = StatusAwaitingManager
	state.PendingDecider = RoleManager
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// dex:group group-id:manager-review group-label:"Manager review"
// dex:explanation text:"Waits up to 3 days for the manager's decision, then moves the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(managerDecisions.ForOne(), dex.Timer(ManagerDeadline)), nil
}

func (awaitManagerDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	// The decision RPC records the decision under the same lock, so it is the source of truth
	// even when the Timer and the decision complete together.
	if state.Decision != nil {
		return routeDecision(state, claim), nil
	}
	if !ctx.HasTimerFired() {
		return dex.GoTo(awaitManagerDecision{}, claim), nil
	}
	state.Escalated = true
	state.Status = StatusAwaitingFinanceDirector
	state.PendingDecider = RoleFinanceDirector
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
}

// dex:group group-id:finance-director-review group-label:"Finance director review"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(directorDecisions.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Decision == nil {
		return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
	}
	return routeDecision(state, claim), nil
}

func routeDecision(state ClaimState, claim Claim) *dex.StepDecision {
	if state.Decision.Approved {
		return dex.GoTo(reimburseClaim{}, claim)
	}
	return dex.GracefulComplete(StatusRejected)
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through payroll using the claim number as the payment reference."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll PayrollService
}

func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: lockState(),
		ExecuteMethodTimeout:  time.Minute,
		// Payroll may be down for hours. Retry with the same reference until it recovers.
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    10 * time.Minute,
			TotalDuration:      30 * 24 * time.Hour,
		},
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	state, err := claimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.PaymentNumber != "" {
		return dex.GracefulComplete(state.PaymentNumber), nil
	}
	// The claim number is stable across retries, timeouts, and redeliveries, and unique per claim,
	// so payroll treats every attempt as the same payment. A timeout after payment is retried safely.
	reference := "expense-claim-" + claim.ClaimNumber
	paymentNumber, err := step.payroll.Pay(ctx, reference, claim.Employee, claim.AmountUSD)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	state.PayrollReference = reference
	state.PaymentNumber = paymentNumber
	state.Status = StatusPaid
	if err := claimState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(paymentNumber), nil
}
