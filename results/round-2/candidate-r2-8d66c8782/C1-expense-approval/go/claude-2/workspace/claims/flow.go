package claims

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// AutoApprovalLimitCents is 500 USD. Claims up to and including it are approved automatically.
	AutoApprovalLimitCents int64 = 500_00
	// ManagerDeadline is how long the manager has before the claim moves to the finance director.
	ManagerDeadline = 3 * 24 * time.Hour

	RoleManager         = "manager"
	RoleFinanceDirector = "finance-director"
	RoleAutomatic       = "automatic"
	roleNone            = "none"

	StatusAwaitingManager         = "awaiting-manager"
	StatusAwaitingFinanceDirector = "awaiting-finance-director"
	StatusApproved                = "approved"
	StatusRejected                = "rejected"
	StatusPaid                    = "paid"

	DecisionApprove = "approve"
	DecisionReject  = "reject"

	// Reasons returned when a decision is not accepted.
	ReasonAlreadyDecided  = "claim-already-decided"
	ReasonEscalated       = "claim-moved-to-finance-director"
	ReasonNotYetEscalated = "claim-not-with-finance-director"
	ReasonNotManager      = "actor-is-not-the-claims-manager"
	ReasonInvalid         = "invalid-decision"

	managerDeadlineTimerID = "manager-deadline"
)

// ClaimInput is the business input of a claim. Amounts are whole US cents.
type ClaimInput struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}

// DecisionInput is what a manager or finance director submits.
type DecisionInput struct {
	Approver string  `json:"approver"`
	Decision string  `json:"decision"` // "approve" or "reject"
	Comment  *string `json:"comment,omitempty"`
}

// Decision is an accepted decision, with the role it came from.
type Decision struct {
	Role     string  `json:"role"`
	Approver string  `json:"approver"`
	Approved bool    `json:"approved"`
	Comment  *string `json:"comment,omitempty"`
}

// DecisionReceipt tells the caller whether its decision counted.
type DecisionReceipt struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var (
	ClaimNumber = dex.DefineAttribute[string]("claim-number")
	// dex:indexed-attribute attribute-key:employee index-key:keyword1 index-type:keyword value-type:string description:"Employee"
	Employee = dex.DefineAttribute[string]("employee",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	Manager     = dex.DefineAttribute[string]("manager")
	AmountCents = dex.DefineAttribute[int64]("amount-cents")
	Description = dex.DefineAttribute[string]("description")
	// dex:indexed-attribute attribute-key:status index-key:keyword2 index-type:keyword value-type:string description:"Claim status"
	Status = dex.DefineAttribute[string]("status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))
	// PendingDecider is the role whose decision counts now: manager, finance-director or none.
	// It is the admission gate for decisions and is locked by every writer.
	// dex:indexed-attribute attribute-key:pending-decider index-key:keyword3 index-type:keyword value-type:string description:"Who has to decide"
	PendingDecider = dex.DefineAttribute[string]("pending-decider",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword3"}))
	DecisionRole    = dex.DefineAttribute[string]("decision-role")
	DecisionBy      = dex.DefineAttribute[string]("decision-by")
	DecisionComment = dex.DefineAttribute[string]("decision-comment")
	PaymentNumber   = dex.DefineAttribute[string]("payment-number")
	// PaymentIssue is set while payroll retries are exhausted and finance must retry the payment.
	PaymentIssue = dex.DefineAttribute[string]("payment-issue")

	ManagerDecisions         = dex.DefineChannel[Decision]("manager-decisions")
	FinanceDirectorDecisions = dex.DefineChannel[Decision]("finance-director-decisions")
	PaymentRetries           = dex.DefineChannel[string]("payment-retries")
)

// ExpenseClaimFlow is one claim from submission to reimbursement.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll PayrollService
}

func NewExpenseClaimFlow(payroll PayrollService) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

func FlowID(claimNumber string) string { return "expense-claim-" + claimNumber }

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(receiveClaim{}),
		dex.DefineStep(awaitManagerDecision{}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(applyDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(awaitPaymentRetry{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			ClaimNumber, Employee, Manager, AmountCents, Description, Status, PendingDecider,
			DecisionRole, DecisionBy, DecisionComment, PaymentNumber, PaymentIssue,
		},
		Channels: []dex.ChannelDef{ManagerDecisions, FinanceDirectorDecisions, PaymentRetries},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	lockPending := []dex.AttributeLock{dex.LockAttribute(PendingDecider)}
	return []dex.RPCDef{
		dex.DefineRPC(flow.DecideAsManager, &dex.RPCOptions{
			LockAttributes: lockPending,
		}),
		dex.DefineRPC(flow.DecideAsFinanceDirector, &dex.RPCOptions{
			LockAttributes: lockPending,
		}),
		dex.DefineRPC(flow.RetryPayment, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(PaymentIssue)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// ---- RPCs -----------------------------------------------------------------

// DecideAsManager admits the manager's decision only while the manager is the
// one who has to decide. Admission happens under the PendingDecider lock, so
// of two simultaneous decisions only one is accepted.
func (*ExpenseClaimFlow) DecideAsManager(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionReceipt], error) {
	return admitDecision(ctx, RoleManager, ManagerDecisions, input)
}

// DecideAsFinanceDirector admits the finance director's decision once the claim has moved to them.
func (*ExpenseClaimFlow) DecideAsFinanceDirector(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionReceipt], error) {
	return admitDecision(ctx, RoleFinanceDirector, FinanceDirectorDecisions, input)
}

func admitDecision(
	ctx dex.Context, role string, channel dex.Channel[Decision], input DecisionInput,
) (*dex.RPCResult[DecisionReceipt], error) {
	rejected := func(reason string) (*dex.RPCResult[DecisionReceipt], error) {
		return &dex.RPCResult[DecisionReceipt]{Output: DecisionReceipt{Reason: reason}}, nil
	}
	if strings.TrimSpace(input.Approver) == "" ||
		(input.Decision != DecisionApprove && input.Decision != DecisionReject) {
		return rejected(ReasonInvalid)
	}
	pending, err := PendingDecider.Get(ctx)
	if err != nil {
		return nil, err
	}
	if pending != role {
		switch {
		case pending == RoleFinanceDirector && role == RoleManager:
			return rejected(ReasonEscalated)
		case pending == RoleManager && role == RoleFinanceDirector:
			return rejected(ReasonNotYetEscalated)
		default:
			return rejected(ReasonAlreadyDecided)
		}
	}
	if role == RoleManager {
		manager, err := Manager.Get(ctx)
		if err != nil {
			return nil, err
		}
		if input.Approver != manager {
			return rejected(ReasonNotManager)
		}
	}
	// Claim the decision: nobody else can be accepted after this commit.
	if err := PendingDecider.Set(ctx, roleNone); err != nil {
		return nil, err
	}
	if err := channel.Publish(ctx, Decision{
		Role: role, Approver: input.Approver, Approved: input.Decision == DecisionApprove, Comment: input.Comment,
	}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionReceipt]{Output: DecisionReceipt{Accepted: true}}, nil
}

// RetryPayment lets finance retry a reimbursement after payroll retries were exhausted.
// It returns false when no payment is waiting for a retry.
func (*ExpenseClaimFlow) RetryPayment(ctx dex.Context, requestedBy string) (*dex.RPCResult[bool], error) {
	if _, err := PaymentIssue.Get(ctx); err != nil {
		var notFound *dex.AttributeNotFoundError
		if errors.As(err, &notFound) {
			return &dex.RPCResult[bool]{Output: false}, nil
		}
		return nil, err
	}
	if err := PaymentIssue.Delete(ctx); err != nil {
		return nil, err
	}
	if err := PaymentRetries.Publish(ctx, requestedBy); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	payment, err := optionalString(PaymentNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"payment-number": payment}}, nil
}

// dex:field attribute-key:claim-number value-type:string editable:false description:"Claim number" ui-slot:title
// dex:field attribute-key:employee value-type:string editable:false description:"Employee"
// dex:field attribute-key:manager value-type:string editable:false description:"Manager"
// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount in US cents"
// dex:field attribute-key:description value-type:string editable:false description:"Description" ui-slot:subtitle
// dex:field attribute-key:status value-type:string editable:false description:"Status" ui-slot:status
// dex:field attribute-key:decision-role value-type:string editable:false description:"Decided by role"
// dex:field attribute-key:decision-by value-type:string editable:false description:"Decided by"
// dex:field attribute-key:decision-comment value-type:string editable:false description:"Decision comment" ui-slot:reason
// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
// dex:field attribute-key:payment-issue value-type:string editable:false description:"Payment issue"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	claimNumber, err := optionalString(ClaimNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	employee, err := optionalString(Employee.Get(ctx))
	if err != nil {
		return nil, err
	}
	manager, err := optionalString(Manager.Get(ctx))
	if err != nil {
		return nil, err
	}
	amount, err := AmountCents.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	description, err := optionalString(Description.Get(ctx))
	if err != nil {
		return nil, err
	}
	status, err := optionalString(Status.Get(ctx))
	if err != nil {
		return nil, err
	}
	role, err := optionalString(DecisionRole.Get(ctx))
	if err != nil {
		return nil, err
	}
	by, err := optionalString(DecisionBy.Get(ctx))
	if err != nil {
		return nil, err
	}
	comment, err := optionalString(DecisionComment.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optionalString(PaymentNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	issue, err := optionalString(PaymentIssue.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-number": claimNumber, "employee": employee, "manager": manager, "amount-cents": amount,
		"description": description, "status": status, "decision-role": role, "decision-by": by,
		"decision-comment": comment, "payment-number": payment, "payment-issue": issue,
	}}, nil
}

func isNotFound(err error) bool {
	var notFound *dex.AttributeNotFoundError
	return errors.As(err, &notFound)
}

func optionalString(value string, err error) (any, error) {
	if err != nil {
		if isNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	return value, nil
}

// ---- Steps ----------------------------------------------------------------

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Record the claim and decide whether it is approved automatically or needs the manager."
type receiveClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (receiveClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	if claim.AmountCents <= 0 || claim.ClaimNumber == "" || claim.Employee == "" || claim.Manager == "" {
		return dex.ForceFail("invalid expense claim"), nil
	}
	for _, write := range []error{
		ClaimNumber.Set(ctx, claim.ClaimNumber), Employee.Set(ctx, claim.Employee),
		Manager.Set(ctx, claim.Manager), AmountCents.Set(ctx, claim.AmountCents),
		Description.Set(ctx, claim.Description),
	} {
		if write != nil {
			return nil, write
		}
	}
	if claim.AmountCents <= AutoApprovalLimitCents {
		if err := PendingDecider.Set(ctx, roleNone); err != nil {
			return nil, err
		}
		return dex.GoTo(applyDecision{}, Decision{Role: RoleAutomatic, Approver: "system", Approved: true}), nil
	}
	if err := PendingDecider.Set(ctx, RoleManager); err != nil {
		return nil, err
	}
	if err := Status.Set(ctx, StatusAwaitingManager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, nil), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait three days for the manager's decision, then move the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(PendingDecider)}}
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	// The decision is declared first, so an accepted decision beats a timer that fires at the same time.
	return dex.AnyOf(
		ManagerDecisions.ForOne(),
		dex.Timer(ManagerDeadline, dex.WithConditionID(managerDeadlineTimerID)),
	), nil
}

func (awaitManagerDecision) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	if ctx.HasTimerFired() {
		pending, err := PendingDecider.Get(ctx)
		if err != nil {
			return nil, err
		}
		if pending != RoleManager {
			// A decision was accepted just before the deadline; it is queued, so consume it.
			return dex.GoTo(awaitManagerDecision{}, nil), nil
		}
		if err := PendingDecider.Set(ctx, RoleFinanceDirector); err != nil {
			return nil, err
		}
		if err := Status.Set(ctx, StatusAwaitingFinanceDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinanceDirectorDecision{}, nil), nil
	}
	decisions, err := ManagerDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(applyDecision{}, decisions[0]), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(FinanceDirectorDecisions.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	decisions, err := FinanceDirectorDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(applyDecision{}, decisions[0]), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Record the accepted decision and route an approval to payment or close a rejection."
type applyDecision struct {
	dex.StepDefaultsNoWaitFor[Decision]
}

func (applyDecision) Execute(ctx dex.Context, decision Decision) (*dex.StepDecision, error) {
	if err := DecisionRole.Set(ctx, decision.Role); err != nil {
		return nil, err
	}
	if err := DecisionBy.Set(ctx, decision.Approver); err != nil {
		return nil, err
	}
	if decision.Comment != nil {
		if err := DecisionComment.Set(ctx, *decision.Comment); err != nil {
			return nil, err
		}
	}
	if !decision.Approved {
		if err := Status.Set(ctx, StatusRejected); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(StatusRejected), nil
	}
	if err := Status.Set(ctx, StatusApproved); err != nil {
		return nil, err
	}
	return dex.GoTo(reimburseClaim{}, nil), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the approved claim through payroll exactly once, using the claim number as the payment reference."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	payroll PayrollService
}

func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		// Payroll may be down for hours: retry with a capped backoff for two days
		// before handing the claim to finance.
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    10 * time.Minute,
			TotalDuration:      48 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(awaitPaymentRetry{}, nil),
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	claimNumber, err := ClaimNumber.Get(ctx)
	if err != nil {
		return nil, err
	}
	employee, err := Employee.Get(ctx)
	if err != nil {
		return nil, err
	}
	amount, err := AmountCents.Get(ctx)
	if err != nil {
		return nil, err
	}
	description, err := Description.Get(ctx)
	if err != nil {
		return nil, err
	}
	// The reference depends only on the claim, so every attempt, retry after a
	// timeout, and manual retry is the same payment for payroll.
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	paymentNumber, err := step.payroll.Reimburse(callCtx, PayrollRequest{
		Reference: claimNumber, Employee: employee, AmountCents: amount, Description: description,
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := PaymentNumber.Set(ctx, paymentNumber); err != nil {
		return nil, err
	}
	if err := Status.Set(ctx, StatusPaid); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(paymentNumber), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"After payroll stays unavailable, record the issue and wait for finance to retry the payment."
type awaitPaymentRetry struct {
	dex.StepDefaults
}

func (awaitPaymentRetry) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	if ctx.RecoveryError() != nil {
		if err := PaymentIssue.Set(ctx, "payroll unavailable; finance must retry the payment"); err != nil {
			return nil, err
		}
	}
	return dex.Until(PaymentRetries.ForOne()), nil
}

func (awaitPaymentRetry) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	if _, err := PaymentRetries.GetConditionResults(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(reimburseClaim{}, nil), nil
}
