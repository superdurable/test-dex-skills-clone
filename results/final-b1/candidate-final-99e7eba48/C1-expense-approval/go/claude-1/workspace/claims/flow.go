// Package claims is the expense claim process: auto-approval, manager and
// finance-director decisions, and exactly-once payroll reimbursement.
package claims

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// AutoApprovalLimitCents is 500 USD. Claims up to and including it are approved automatically.
	AutoApprovalLimitCents int64 = 500_00
	// ManagerDecisionWindow is how long the manager has before the claim moves to the finance director.
	ManagerDecisionWindow = 3 * 24 * time.Hour
)

// Claim status values.
const (
	StatusAwaitingManager         = "awaiting-manager"
	StatusAwaitingFinanceDirector = "awaiting-finance-director"
	StatusApproved                = "approved"
	StatusRejected                = "rejected"
	StatusPaid                    = "paid"
)

// Decision roles. RoleAutomatic marks a claim approved by the amount rule.
const (
	RoleManager         = "manager"
	RoleFinanceDirector = "finance_director"
	RoleAutomatic       = "automatic"
)

// Claim is the start input and the business record.
type Claim struct {
	ClaimNumber string `json:"claimNumber"`
	EmployeeID  string `json:"employeeId"`
	ManagerID   string `json:"managerId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}

// DecisionRecord is the one decision that counted.
type DecisionRecord struct {
	Role      string `json:"role"`
	DeciderID string `json:"deciderId"`
	Approved  bool   `json:"approved"`
	Comment   string `json:"comment,omitempty"`
}

// DecisionInput is a manager's or finance director's decision.
type DecisionInput struct {
	DeciderID string  `json:"deciderId"`
	Approve   bool    `json:"approve"`
	Comment   *string `json:"comment,omitempty"`
}

// DecisionOutcome tells the caller whether their decision was accepted.
type DecisionOutcome struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Claim status"
var ClaimStatus = dex.DefineAttribute[string]("claim-status",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))

var (
	ClaimRecord   = dex.DefineAttribute[Claim]("claim-record")
	ClaimDecision = dex.DefineAttribute[DecisionRecord]("claim-decision")
	PaymentNumber = dex.DefineAttribute[string]("payroll-payment-number")
	ManagerWake   = dex.DefineChannel[DecisionRecord]("manager-decisions")
	DirectorWake  = dex.DefineChannel[DecisionRecord]("finance-director-decisions")
)

const payrollPauseBy = time.Hour

// ExpenseClaimFlow is one claim, from submission to payment or rejection.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll PayrollService
}

func NewExpenseClaimFlow(payroll PayrollService) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(reviewClaimAmount{}),
		dex.DefineStep(awaitManagerDecision{}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(pausePayrollRetry{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ClaimStatus, ClaimRecord, ClaimDecision, PaymentNumber},
		Channels:   []dex.ChannelDef{ManagerWake, DirectorWake},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	statusLock := []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitManagerDecision, &dex.RPCOptions{LockAttributes: statusLock}),
		dex.DefineRPC(flow.SubmitFinanceDirectorDecision, &dex.RPCOptions{LockAttributes: statusLock}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// SubmitManagerDecision counts only while the manager owns the claim and only
// for the employee's manager. The status lock makes the first decision the only one.
func (*ExpenseClaimFlow) SubmitManagerDecision(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionOutcome], error) {
	return recordDecision(ctx, input, RoleManager, StatusAwaitingManager, ManagerWake)
}

// SubmitFinanceDirectorDecision counts only after the claim moved to the finance director.
func (*ExpenseClaimFlow) SubmitFinanceDirectorDecision(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionOutcome], error) {
	return recordDecision(ctx, input, RoleFinanceDirector, StatusAwaitingFinanceDirector, DirectorWake)
}

func recordDecision(ctx dex.Context, input DecisionInput, role, expectedStatus string, wake dex.ChannelDef) (*dex.RPCResult[DecisionOutcome], error) {
	rejectWith := func(reason string) (*dex.RPCResult[DecisionOutcome], error) {
		return &dex.RPCResult[DecisionOutcome]{Output: DecisionOutcome{Reason: reason}}, nil
	}
	status, err := ClaimStatus.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return rejectWith("claim is not ready for a decision yet")
	}
	if err != nil {
		return nil, err
	}
	if status != expectedStatus {
		return rejectWith("decision not accepted: claim is " + status + " and no longer waits for the " + role)
	}
	if role == RoleManager {
		claim, err := ClaimRecord.Get(ctx)
		if err != nil {
			return nil, err
		}
		if input.DeciderID != claim.ManagerID {
			return rejectWith("decision not accepted: only the employee's manager can decide this claim")
		}
	}
	record := DecisionRecord{Role: role, DeciderID: input.DeciderID, Approved: input.Approve}
	if input.Comment != nil {
		record.Comment = *input.Comment
	}
	next := StatusRejected
	if input.Approve {
		next = StatusApproved
	}
	if err := ClaimDecision.Set(ctx, record); err != nil {
		return nil, err
	}
	if err := ClaimStatus.Set(ctx, next); err != nil {
		return nil, err
	}
	if err := publishWake(ctx, role, record); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionOutcome]{Output: DecisionOutcome{Accepted: true}}, nil
}

func publishWake(ctx dex.Context, role string, record DecisionRecord) error {
	if role == RoleManager {
		return ManagerWake.Publish(ctx, record)
	}
	return DirectorWake.Publish(ctx, record)
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Records the claim and approves it automatically when it is 500 USD or less."
type reviewClaimAmount struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (reviewClaimAmount) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	if err := ClaimRecord.Set(ctx, claim); err != nil {
		return nil, err
	}
	if claim.AmountCents <= AutoApprovalLimitCents {
		if err := ClaimDecision.Set(ctx, DecisionRecord{Role: RoleAutomatic, Approved: true}); err != nil {
			return nil, err
		}
		if err := ClaimStatus.Set(ctx, StatusApproved); err != nil {
			return nil, err
		}
		return dex.GoTo(reimburseClaim{}, claim), nil
	}
	if err := ClaimStatus.Set(ctx, StatusAwaitingManager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Waits three days for the manager, then hands the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(ManagerWake.ForOne(), dex.Timer(ManagerDecisionWindow)), nil
}

func (awaitManagerDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	// The status lock orders this Step against the manager RPC: either the
	// manager's decision was accepted first, or the claim moves on and later
	// manager decisions are refused.
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch status {
	case StatusAwaitingManager:
		if !ctx.HasTimerFired() {
			return nil, errors.New("manager wait ended without a decision or the deadline")
		}
		if err := ClaimStatus.Set(ctx, StatusAwaitingFinanceDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
	case StatusApproved:
		return dex.GoTo(reimburseClaim{}, claim), nil
	default:
		return dex.GracefulComplete(status), nil
	}
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(DirectorWake.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	decision, err := DirectorWake.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if decision[0].Approved {
		return dex.GoTo(reimburseClaim{}, claim), nil
	}
	return dex.GracefulComplete(StatusRejected), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburses the employee through payroll once, using a reference derived from the claim number."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll PayrollService
}

func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    10 * time.Minute,
			TotalDuration:      6 * time.Hour,
		},
		// After the retry budget, wait and try again with the same reference.
		ExecuteFailure: dex.ProceedToOnExecuteFailure(pausePayrollRetry{}, nil),
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	// The reference is the business identity of the claim, so every attempt,
	// including one after a timeout that already paid, is the same payment.
	number, err := step.payroll.Pay(ctx, PayrollRequest{
		Reference:   PayrollReference(claim.ClaimNumber),
		Employee:    claim.EmployeeID,
		AmountCents: claim.AmountCents,
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := PaymentNumber.Set(ctx, number); err != nil {
		return nil, err
	}
	if err := ClaimStatus.Set(ctx, StatusPaid); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(number), nil
}

// PayrollReference is the payroll idempotency reference for a claim.
func PayrollReference(claimNumber string) string { return "expense-claim-" + claimNumber }

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pauses for an hour after payroll stayed unavailable, then retries the same payment."
type pausePayrollRetry struct {
	dex.StepDefaults
}

func (pausePayrollRetry) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(dex.Timer(payrollPauseBy)), nil
}

func (pausePayrollRetry) Execute(_ dex.Context, claim Claim) (*dex.StepDecision, error) {
	return dex.GoTo(reimburseClaim{}, claim), nil
}

// GetDexSummary has no extra list fields; the indexed status already shows.
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim-status value-type:string editable:false description:"Claim status" ui-slot:status
// dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := optionalString(ClaimStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optionalString(PaymentNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-status":           status,
		"payroll-payment-number": payment,
	}}, nil
}

func optionalString(value string, err error) (any, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return value, nil
}
