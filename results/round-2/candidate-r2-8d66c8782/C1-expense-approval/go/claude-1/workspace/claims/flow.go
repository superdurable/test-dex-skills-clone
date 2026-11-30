// Package claims holds the expense claim approval and reimbursement process.
package claims

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Business constants. The amounts are US cents so that no money is ever a float.
const (
	AutoApprovalLimitCents int64 = 500_00
	ManagerDeadline              = 3 * 24 * time.Hour
	payrollCallTimeout           = 20 * time.Second
)

// Claim states visible to employees, managers and the finance director.
const (
	StatusPendingManager         = "PENDING_MANAGER"
	StatusPendingFinanceDirector = "PENDING_FINANCE_DIRECTOR"
	StatusApproved               = "APPROVED"
	StatusRejected               = "REJECTED"
	StatusPaid                   = "PAID"
)

// Who decided.
const (
	SourceAutomatic       = "AUTOMATIC"
	SourceManager         = "MANAGER"
	SourceFinanceDirector = "FINANCE_DIRECTOR"
)

// ClaimInput is the business fact set supplied when a claim is submitted.
type ClaimInput struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountUsdCents"`
	Description string `json:"description"`
}

// Decision is the single decision that counts for a claim.
type Decision struct {
	Source   string  `json:"source"`
	Actor    string  `json:"actor"`
	Approved bool    `json:"approved"`
	Comment  *string `json:"comment,omitempty"`
}

// DecisionRequest is what a manager or the finance director submits.
type DecisionRequest struct {
	Source   string  `json:"source"` // SourceManager or SourceFinanceDirector
	Actor    string  `json:"actor"`
	Approved bool    `json:"approved"`
	Comment  *string `json:"comment,omitempty"`
}

// DecisionReceipt tells the caller whether the decision counted.
type DecisionReceipt struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// RetryRequest asks the Flow to try the payroll payment again after automatic retries ran out.
type RetryRequest struct {
	RequestedBy string `json:"requestedBy"`
}

// PayrollRequest is one reimbursement. Reference is chosen by us and makes repeats one payment.
type PayrollRequest struct {
	Reference   string
	Employee    string
	AmountCents int64
}

// PayrollService is the external payroll system.
type PayrollService interface {
	// Reimburse returns the payroll payment number. A repeated Reference never pays twice.
	Reimburse(ctx context.Context, request PayrollRequest) (string, error)
}

var (
	// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Current claim status"
	ClaimStatus = dex.DefineAttribute[string]("claim-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	ClaimRecord      = dex.DefineAttribute[ClaimInput]("claim")
	PendingDecider   = dex.DefineAttribute[string]("claim-pending-decider")
	ClaimDecision    = dex.DefineAttribute[Decision]("claim-decision")
	PayrollPayment   = dex.DefineAttribute[string]("payroll-payment-number")
	ManagerDecisions = dex.DefineChannel[Decision]("manager-decisions")
	DirectorDecision = dex.DefineChannel[Decision]("finance-director-decisions")
	PayrollRetries   = dex.DefineChannel[RetryRequest]("payroll-retries")
)

// ExpenseClaimFlow is one expense claim from submission to reimbursement.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll         PayrollService
	financeDirector string
}

// NewExpenseClaimFlow wires the payroll service and the finance director's identity.
func NewExpenseClaimFlow(payroll PayrollService, financeDirector string) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll, financeDirector: financeDirector}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(evaluateClaim{}),
		dex.DefineStep(awaitManagerDecision{financeDirector: flow.financeDirector}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(awaitPayrollRetry{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ClaimStatus, ClaimRecord, PendingDecider, ClaimDecision, PayrollPayment},
		Channels:   []dex.ChannelDef{ManagerDecisions, DirectorDecision, PayrollRetries},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitClaimDecision, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)},
		}),
		dex.DefineRPC(flow.RequestPayrollRetry, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Record the claim, approve it automatically when it is small, otherwise ask the manager."
type evaluateClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (evaluateClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	if err := ClaimRecord.Set(ctx, claim); err != nil {
		return nil, err
	}
	if claim.AmountCents <= AutoApprovalLimitCents {
		if err := ClaimDecision.Set(ctx, Decision{Source: SourceAutomatic, Approved: true}); err != nil {
			return nil, err
		}
		if err := setState(ctx, StatusApproved, ""); err != nil {
			return nil, err
		}
		return dex.GoTo(reimburseClaim{}, nil), nil
	}
	if err := setState(ctx, StatusPendingManager, claim.Manager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, nil), nil
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Wait three days for the manager's decision, then hand the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
	financeDirector string
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.AnyOf(ManagerDecisions.ForOne(), dex.Timer(ManagerDeadline)), nil
}

func (step awaitManagerDecision) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	// The decision RPC and this Step share the ClaimStatus lock, so a decision that was
	// accepted before escalation is honored even when the Timer also fired.
	decision, found, err := readDecision(ctx)
	if err != nil {
		return nil, err
	}
	if found {
		if err := recordOutcome(ctx, decision); err != nil {
			return nil, err
		}
		if decision.Approved {
			return dex.GoTo(reimburseClaim{}, nil), nil
		}
		return dex.GracefulComplete(StatusRejected), nil
	}
	if ctx.HasTimerFired() {
		if err := setState(ctx, StatusPendingFinanceDirector, step.financeDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinanceDirectorDecision{}, nil), nil
	}
	return dex.GoTo(awaitManagerDecision{}, nil), nil
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(DirectorDecision.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	decision, found, err := readDecision(ctx)
	if err != nil {
		return nil, err
	}
	if !found {
		return dex.GoTo(awaitFinanceDirectorDecision{}, nil), nil
	}
	if err := recordOutcome(ctx, decision); err != nil {
		return nil, err
	}
	if decision.Approved {
		return dex.GoTo(reimburseClaim{}, nil), nil
	}
	return dex.GracefulComplete(StatusRejected), nil
}

// dex:group group-id:reimburse group-label:"Reimburse"
// dex:explanation text:"Pay the approved claim through payroll, using one reference per claim so it is paid once."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	payroll PayrollService
}

func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * payrollCallTimeout,
		// Payroll can be down for hours: keep retrying the same reference for a day.
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    15 * time.Minute,
			TotalDuration:      24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(awaitPayrollRetry{}, nil),
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	claim, err := ClaimRecord.Get(ctx)
	if err != nil {
		return nil, err
	}
	callContext, cancel := context.WithTimeout(ctx, payrollCallTimeout)
	defer cancel()
	// The reference depends only on the claim number, so every attempt, every retry,
	// and every manual retry of this claim is the same payment to payroll.
	paymentNumber, err := step.payroll.Reimburse(callContext, PayrollRequest{
		Reference:   PayrollReference(claim.ClaimNumber),
		Employee:    claim.Employee,
		AmountCents: claim.AmountCents,
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := PayrollPayment.Set(ctx, paymentNumber); err != nil {
		return nil, err
	}
	if err := setState(ctx, StatusPaid, ""); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(paymentNumber), nil
}

// PayrollReference is the caller-chosen payroll reference of a claim.
func PayrollReference(claimNumber string) string { return "expense-claim-" + claimNumber }

// dex:group group-id:reimburse group-label:"Reimburse"
// dex:explanation text:"Wait for a finance operator to retry the payment after automatic retries ran out."
type awaitPayrollRetry struct {
	dex.StepDefaults
}

func (awaitPayrollRetry) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(PayrollRetries.ForOne()), nil
}

func (awaitPayrollRetry) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GoTo(reimburseClaim{}, nil), nil
}

// SubmitClaimDecision admits at most one decision per claim. Under the ClaimStatus lock it
// checks the stage, the deciding person and whether a decision was already accepted,
// then records it. The receipt tells the caller whether theirs counted.
//
// dex:input field-name:source value-type:string source:user required:true description:"MANAGER or FINANCE_DIRECTOR"
// dex:input field-name:actor value-type:string source:user required:true description:"Deciding person"
// dex:input field-name:approved value-type:boolean source:user required:true description:"Approve the claim"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
func (flow *ExpenseClaimFlow) SubmitClaimDecision(
	ctx dex.Context,
	request DecisionRequest,
) (*dex.RPCResult[DecisionReceipt], error) {
	reject := func(reason string) (*dex.RPCResult[DecisionReceipt], error) {
		return &dex.RPCResult[DecisionReceipt]{Output: DecisionReceipt{Reason: reason}}, nil
	}
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return reject("the claim is not ready for a decision")
	}
	claim, err := ClaimRecord.Get(ctx)
	if err != nil {
		return nil, err
	}
	if _, found, err := readDecision(ctx); err != nil {
		return nil, err
	} else if found {
		return reject("another decision was already accepted for this claim")
	}
	decision := Decision{Source: request.Source, Actor: request.Actor, Approved: request.Approved, Comment: request.Comment}
	switch request.Source {
	case SourceManager:
		if status != StatusPendingManager {
			return reject("the claim is no longer waiting for the manager")
		}
		if request.Actor != claim.Manager {
			return reject("only the employee's manager can decide at this stage")
		}
		if err := ClaimDecision.Set(ctx, decision); err != nil {
			return nil, err
		}
		if err := ManagerDecisions.Publish(ctx, decision); err != nil {
			return nil, err
		}
	case SourceFinanceDirector:
		if status != StatusPendingFinanceDirector {
			return reject("the claim is not waiting for the finance director")
		}
		if request.Actor != flow.financeDirector {
			return reject("only the finance director can decide at this stage")
		}
		if err := ClaimDecision.Set(ctx, decision); err != nil {
			return nil, err
		}
		if err := DirectorDecision.Publish(ctx, decision); err != nil {
			return nil, err
		}
	default:
		return reject("unknown decision source")
	}
	return &dex.RPCResult[DecisionReceipt]{Output: DecisionReceipt{Accepted: true}}, nil
}

// RequestPayrollRetry restarts the payment after automatic retries ran out.
func (*ExpenseClaimFlow) RequestPayrollRetry(ctx dex.Context, request RetryRequest) (*dex.RPCResult[dex.None], error) {
	if err := PayrollRetries.Publish(ctx, request); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// GetDexSummary has no extra fields: the indexed status already shows in lists.
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim-status value-type:string editable:false description:"Current status" ui-slot:status
// dex:field attribute-key:claim-pending-decider value-type:string editable:false description:"Who has to decide"
// dex:field attribute-key:payroll-payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := optionalString(ClaimStatus.Get(ctx))
	if err != nil {
		return nil, err
	}
	decider, err := optionalString(PendingDecider.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optionalString(PayrollPayment.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-status":           status,
		"claim-pending-decider":  decider,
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

func readDecision(ctx dex.Context) (Decision, bool, error) {
	decision, err := ClaimDecision.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return Decision{}, false, nil
	}
	if err != nil {
		return Decision{}, false, err
	}
	return decision, true, nil
}

func setState(ctx dex.Context, status, decider string) error {
	if err := ClaimStatus.Set(ctx, status); err != nil {
		return err
	}
	if decider == "" {
		return PendingDecider.Delete(ctx)
	}
	return PendingDecider.Set(ctx, decider)
}

func recordOutcome(ctx dex.Context, decision Decision) error {
	if decision.Approved {
		return setState(ctx, StatusApproved, "")
	}
	return setState(ctx, StatusRejected, "")
}
