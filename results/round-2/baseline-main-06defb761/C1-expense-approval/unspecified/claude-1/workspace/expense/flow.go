// Package expense implements the expense-claim approval and reimbursement process.
//
// Design (see README.md): one Flow per claim, Flow ID "expense-claim-<claimNumber>".
// Status is the single source of truth for who may decide; every decision RPC takes
// the Status lock and checks it, so only the first decision is accepted. Payroll is
// called only from the reimburse Step, with the claim number as the payroll reference.
package expense

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Claim statuses. PendingManager and PendingFinanceDirector name who has to decide.
const (
	StatusPendingManager         = "pending_manager"
	StatusPendingFinanceDirector = "pending_finance_director"
	StatusApproved               = "approved" // approved, payment not yet confirmed
	StatusRejected               = "rejected"
	StatusPaid                   = "paid"
)

// Decision roles.
const (
	RoleManager         = "manager"
	RoleFinanceDirector = "finance_director"
	RoleAutomatic       = "automatic"
)

// AutoApprovalLimitCents is 500 USD; claims up to and including it are approved automatically.
const AutoApprovalLimitCents int64 = 500_00

// FlowIDFor returns the stable Flow ID of a claim.
func FlowIDFor(claimNumber string) string { return "expense-claim-" + claimNumber }

// PayrollReference is the caller-chosen idempotency reference sent to payroll.
func PayrollReference(claimNumber string) string { return "expense-claim-" + claimNumber }

// PayrollService is the external payroll system. Repeated calls with the same
// reference must be treated as one payment.
type PayrollService interface {
	Reimburse(ctx context.Context, reference, employeeID string, amountCents int64) (paymentNumber string, err error)
}

// ClaimInput is the start input of the Flow. Amount is in US cents.
type ClaimInput struct {
	ClaimNumber string `json:"claimNumber"`
	EmployeeID  string `json:"employeeId"`
	ManagerID   string `json:"managerId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}

// DecisionInput is a manager or finance director decision.
type DecisionInput struct {
	Role      string  `json:"role"` // RoleManager or RoleFinanceDirector
	DeciderID string  `json:"deciderId"`
	Approve   bool    `json:"approve"`
	Comment   *string `json:"comment,omitempty"`
}

// DecisionResult tells the caller whether its decision counted.
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var (
	// dex:indexed-attribute attribute-key:claim-number index-key:keyword1 index-type:keyword value-type:string description:"Claim number"
	ClaimNumber = dex.DefineAttribute[string]("claim-number",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	// dex:indexed-attribute attribute-key:claim-status index-key:keyword2 index-type:keyword value-type:string description:"Claim status"
	ClaimStatus = dex.DefineAttribute[string]("claim-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))
	// dex:indexed-attribute attribute-key:pending-decider index-key:keyword3 index-type:keyword value-type:string description:"Who has to decide: manager or finance_director; empty when decided"
	PendingDecider = dex.DefineAttribute[string]("pending-decider",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword3"}))
	EmployeeID  = dex.DefineAttribute[string]("employee-id")
	ManagerID   = dex.DefineAttribute[string]("manager-id")
	AmountCents = dex.DefineAttribute[int64]("amount-cents")
	Description = dex.DefineAttribute[string]("description")
	// DecisionRole is manager, finance_director, or automatic.
	DecisionRole      = dex.DefineAttribute[string]("decision-role")
	DecisionBy        = dex.DefineAttribute[string]("decision-by")
	DecisionComment   = dex.DefineAttribute[string]("decision-comment")
	PayrollPaymentNum = dex.DefineAttribute[string]("payroll-payment-number")

	ManagerWakeups  = dex.DefineChannel[string]("manager-wakeups")
	DirectorWakeups = dex.DefineChannel[string]("finance-director-wakeups")
)

// ExpenseClaimFlow is one expense claim from submission to reimbursement.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll         PayrollService
	financeDirector string
	managerTimeout  time.Duration
}

// NewExpenseClaimFlow builds the Flow. managerTimeout is 3 days in production.
func NewExpenseClaimFlow(payroll PayrollService, financeDirectorID string, managerTimeout time.Duration) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll, financeDirector: financeDirectorID, managerTimeout: managerTimeout}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(submitClaim{}),
		dex.DefineStep(awaitManagerDecision{timeout: flow.managerTimeout}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(retryReimbursement{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ClaimNumber, ClaimStatus, PendingDecider, EmployeeID, ManagerID,
			AmountCents, Description, DecisionRole, DecisionBy, DecisionComment, PayrollPaymentNum},
		Channels: []dex.ChannelDef{ManagerWakeups, DirectorWakeups},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.DecideClaim, &dex.RPCOptions{
			LockAttributes:  []dex.AttributeLock{dex.LockAttribute(ClaimStatus)},
			IsTransactional: true,
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// DecideClaim records a decision only if the caller is the current decider and
// nobody has decided yet. The Status lock serializes concurrent callers, so the
// loser sees the winner's state and is told its decision was not accepted.
//
// dex:input field-name:role value-type:string source:user required:true description:"manager or finance_director"
func (flow *ExpenseClaimFlow) DecideClaim(ctx dex.Context, in DecisionInput) (*dex.RPCResult[DecisionResult], error) {
	reject := func(reason string) (*dex.RPCResult[DecisionResult], error) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: false, Reason: reason}}, nil
	}
	status, err := optional(ClaimStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	if status == "" {
		return reject("claim is still being registered; try again")
	}
	var publish func() error
	switch in.Role {
	case RoleManager:
		managerID, err := ManagerID.Get(ctx)
		if err != nil {
			return nil, err
		}
		if in.DeciderID != managerID {
			return reject("caller is not this claim's manager")
		}
		if status != StatusPendingManager {
			return reject(notPendingReason(status))
		}
		publish = func() error { return ManagerWakeups.Publish(ctx, in.Role) }
	case RoleFinanceDirector:
		if in.DeciderID != flow.financeDirector {
			return reject("caller is not the finance director")
		}
		if status != StatusPendingFinanceDirector {
			return reject(notPendingReason(status))
		}
		publish = func() error { return DirectorWakeups.Publish(ctx, in.Role) }
	default:
		return reject("unknown role " + in.Role)
	}
	employee, err := EmployeeID.Get(ctx)
	if err != nil {
		return nil, err
	}
	if in.DeciderID == employee {
		return reject("employees cannot decide their own claims")
	}

	next := StatusRejected
	if in.Approve {
		next = StatusApproved
	}
	comment := ""
	if in.Comment != nil {
		comment = *in.Comment
	}
	for _, write := range []error{
		ClaimStatus.Set(ctx, next),
		PendingDecider.Set(ctx, ""),
		DecisionRole.Set(ctx, in.Role),
		DecisionBy.Set(ctx, in.DeciderID),
		DecisionComment.Set(ctx, comment),
		publish(), // wakes the waiting Step; Status is the truth
	} {
		if write != nil {
			return nil, write
		}
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}

func notPendingReason(status string) string {
	switch status {
	case StatusPendingFinanceDirector:
		return "claim is now with the finance director"
	case StatusPendingManager:
		return "claim is awaiting the manager"
	default:
		return "claim already " + status
	}
}

// ---- Steps ----

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the claim and approve it automatically when it is 500 USD or less."
type submitClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (submitClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	if claim.ClaimNumber == "" || claim.AmountCents <= 0 {
		return dex.ForceFail("invalid claim"), nil
	}
	sets := []error{
		ClaimNumber.Set(ctx, claim.ClaimNumber), EmployeeID.Set(ctx, claim.EmployeeID),
		ManagerID.Set(ctx, claim.ManagerID), AmountCents.Set(ctx, claim.AmountCents),
		Description.Set(ctx, claim.Description),
	}
	for _, err := range sets {
		if err != nil {
			return nil, err
		}
	}
	if claim.AmountCents <= AutoApprovalLimitCents {
		for _, err := range []error{ClaimStatus.Set(ctx, StatusApproved), PendingDecider.Set(ctx, ""),
			DecisionRole.Set(ctx, RoleAutomatic)} {
			if err != nil {
				return nil, err
			}
		}
		return dex.GoTo(reimburseClaim{}, claim.ClaimNumber), nil
	}
	if err := ClaimStatus.Set(ctx, StatusPendingManager); err != nil {
		return nil, err
	}
	if err := PendingDecider.Set(ctx, RoleManager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim.ClaimNumber), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait for the manager; after the deadline hand the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
	timeout time.Duration
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (step awaitManagerDecision) WaitFor(_ dex.Context, _ string) (*dex.Wait, error) {
	return dex.AnyOf(ManagerWakeups.ForOne(), dex.Timer(step.timeout)), nil
}

func (awaitManagerDecision) Execute(ctx dex.Context, claimNumber string) (*dex.StepDecision, error) {
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch status {
	case StatusApproved:
		return dex.GoTo(reimburseClaim{}, claimNumber), nil
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected), nil
	case StatusPendingManager:
		if !ctx.HasTimerFired() {
			return nil, errors.New("woken without a decision or deadline")
		}
		// Under the Status lock: a decision accepted before this point is honored above;
		// from now on manager decisions are refused.
		if err := ClaimStatus.Set(ctx, StatusPendingFinanceDirector); err != nil {
			return nil, err
		}
		if err := PendingDecider.Set(ctx, RoleFinanceDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinanceDirectorDecision{}, claimNumber), nil
	}
	return dex.ForceFail("unexpected status " + status), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ string) (*dex.Wait, error) {
	return dex.Until(DirectorWakeups.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claimNumber string) (*dex.StepDecision, error) {
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch status {
	case StatusApproved:
		return dex.GoTo(reimburseClaim{}, claimNumber), nil
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected), nil
	}
	return dex.ForceFail("unexpected status " + status), nil
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pay the approved claim through payroll using the claim number as the payment reference."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[string]
	payroll PayrollService
}

// Payroll can be down for hours and can time out after paying. Retry with capped
// backoff for up to a week; the stable reference makes every retry the same payment.
func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    10 * time.Minute,
			TotalDuration:      7 * 24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(retryReimbursement{}, nil),
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, claimNumber string) (*dex.StepDecision, error) {
	employee, err := EmployeeID.Get(ctx)
	if err != nil {
		return nil, err
	}
	amount, err := AmountCents.Get(ctx)
	if err != nil {
		return nil, err
	}
	number, err := step.payroll.Reimburse(ctx, PayrollReference(claimNumber), employee, amount)
	if err != nil {
		return nil, err // transient: retried with the same reference
	}
	if err := PayrollPaymentNum.Set(ctx, number); err != nil {
		return nil, err
	}
	if err := ClaimStatus.Set(ctx, StatusPaid); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(number), nil
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"After a week of payroll failures, start another round of reimbursement attempts with the same reference."
type retryReimbursement struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (retryReimbursement) Execute(_ dex.Context, claimNumber string) (*dex.StepDecision, error) {
	return dex.GoTo(reimburseClaim{}, claimNumber), nil
}

// ---- Dex Web views ----

func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim-number value-type:string editable:false description:"Claim number" ui-slot:title
// dex:field attribute-key:claim-status value-type:string editable:false description:"Status" ui-slot:status
// dex:field attribute-key:pending-decider value-type:string editable:false description:"Pending decider"
// dex:field attribute-key:employee-id value-type:string editable:false description:"Employee"
// dex:field attribute-key:manager-id value-type:string editable:false description:"Manager"
// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount (US cents)"
// dex:field attribute-key:description value-type:string editable:false description:"Description"
// dex:field attribute-key:decision-role value-type:string editable:false description:"Decided by role"
// dex:field attribute-key:decision-by value-type:string editable:false description:"Decided by"
// dex:field attribute-key:decision-comment value-type:string editable:false description:"Decision comment"
// dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	number, err := optional(ClaimNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	status, err := optional(ClaimStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	pending, err := optional(PendingDecider.Get(ctx))
	if err != nil {
		return nil, err
	}
	employee, err := optional(EmployeeID.Get(ctx))
	if err != nil {
		return nil, err
	}
	manager, err := optional(ManagerID.Get(ctx))
	if err != nil {
		return nil, err
	}
	amount, err := optional(AmountCents.Get(ctx))
	if err != nil {
		return nil, err
	}
	description, err := optional(Description.Get(ctx))
	if err != nil {
		return nil, err
	}
	role, err := optional(DecisionRole.Get(ctx))
	if err != nil {
		return nil, err
	}
	by, err := optional(DecisionBy.Get(ctx))
	if err != nil {
		return nil, err
	}
	comment, err := optional(DecisionComment.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optional(PayrollPaymentNum.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-number": number, "claim-status": status, "pending-decider": pending, "employee-id": employee,
		"manager-id": manager, "amount-cents": amount, "description": description, "decision-role": role,
		"decision-by": by, "decision-comment": comment, "payroll-payment-number": payment,
	}}, nil
}

// optional maps an unset Attribute to its zero value.
func optional[T any](value T, err error) (T, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		var zero T
		return zero, nil
	}
	return value, err
}
