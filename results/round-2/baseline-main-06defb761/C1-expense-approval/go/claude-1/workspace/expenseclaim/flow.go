// Package expenseclaim holds the durable expense-claim process.
//
// One ExpenseClaimFlow run is one claim. Its Flow ID is derived from the
// claim number, so a claim number can be started only once.
package expenseclaim

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"google.golang.org/grpc/codes"
	grpcstatus "google.golang.org/grpc/status"
)

// Claim statuses, readable at any time.
const (
	StatusSubmitted              = "SUBMITTED"
	StatusPendingManager         = "PENDING_MANAGER"
	StatusPendingFinanceDirector = "PENDING_FINANCE_DIRECTOR"
	StatusApproved               = "APPROVED"
	StatusRejected               = "REJECTED"
	StatusPaid                   = "PAID"
)

// Roles that can decide a claim.
const (
	RoleAutomatic       = "automatic"
	RoleManager         = "manager"
	RoleFinanceDirector = "finance-director"
)

const (
	// AutoApprovalLimitCents is 500 USD. Claims up to and including it are approved automatically.
	AutoApprovalLimitCents int64 = 500_00
	// DefaultManagerDeadline is how long the manager has before the claim moves to the finance director.
	DefaultManagerDeadline = 3 * 24 * time.Hour
	payrollRetryPause      = time.Hour
)

// FlowID is the stable Flow ID of a claim.
func FlowID(claimNumber string) string { return "expense-claim-" + claimNumber }

// PayrollReference is the caller-chosen payment reference. It depends only on
// the claim, so every retry of the payment is the same payment.
func PayrollReference(claimNumber string) string { return "expense-claim-" + claimNumber }

// Claim is the start input.
type Claim struct {
	ClaimNumber string `json:"claimNumber"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}

// PayrollRequest asks the payroll service to pay a claim.
type PayrollRequest struct {
	Reference   string
	Employee    string
	AmountCents int64
}

// PayrollService reimburses an employee. Calls with the same Reference are one payment.
type PayrollService interface {
	Reimburse(ctx context.Context, request PayrollRequest) (PaymentNumber string, err error)
}

// ErrPayrollRejected marks a permanent payroll refusal. Any other error is retried.
var ErrPayrollRejected = errors.New("payroll rejected the reimbursement")

var (
	ClaimNumber     = dex.DefineAttribute[string]("claim-number")
	Employee        = dex.DefineAttribute[string]("employee")
	Manager         = dex.DefineAttribute[string]("manager")
	AmountCents     = dex.DefineAttribute[int64]("amount-cents")
	Description     = dex.DefineAttribute[string]("description")
	DecisionRole    = dex.DefineAttribute[string]("decision-role")
	DecisionBy      = dex.DefineAttribute[string]("decision-by")
	DecisionComment = dex.DefineAttribute[string]("decision-comment")
	PaymentNumber   = dex.DefineAttribute[string]("payment-number")

	// dex:indexed-attribute attribute-key:claim-status index-key:keyword1 index-type:keyword value-type:string description:"Current claim status"
	ClaimStatus = dex.DefineAttribute[string]("claim-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	// dex:indexed-attribute attribute-key:pending-decider index-key:keyword2 index-type:keyword value-type:string description:"Who has to decide the claim"
	PendingDecider = dex.DefineAttribute[string]("pending-decider",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))

	// decisionMade wakes the step that waits for a decision. The decision itself
	// is committed by the RPC, under the status lock, before the message is published.
	decisionMade = dex.DefineChannel[decisionSignal]("decision-made")
)

// decisionSignal is the wake-up message; the decision itself lives in Attributes.
type decisionSignal struct {
	Role string `json:"role"`
}

// ExpenseClaimFlow is one expense claim from submission to payment.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll         PayrollService
	managerDeadline time.Duration
}

// NewExpenseClaimFlow builds the Flow. A zero managerDeadline means three days.
func NewExpenseClaimFlow(payroll PayrollService, managerDeadline time.Duration) *ExpenseClaimFlow {
	if payroll == nil {
		panic("expense claim flow needs a payroll service")
	}
	if managerDeadline <= 0 {
		managerDeadline = DefaultManagerDeadline
	}
	return &ExpenseClaimFlow{payroll: payroll, managerDeadline: managerDeadline}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(submitClaim{}),
		dex.DefineStep(awaitManagerDecision{deadline: flow.managerDeadline}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(pausePayrollRetry{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			ClaimNumber, Employee, Manager, AmountCents, Description,
			DecisionRole, DecisionBy, DecisionComment, PaymentNumber, ClaimStatus, PendingDecider,
		},
		Channels: []dex.ChannelDef{decisionMade},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	lockStatus := []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.DecideAsManager, &dex.RPCOptions{
			Action: dex.DefineAction("Decide as manager",
				dex.WhenAttributeMatches(ClaimStatus, dex.AttributeMatchEqual(StatusPendingManager)),
				dex.ActionRequiresPermission("expense.manager.decide")),
			LockAttributes: lockStatus,
		}),
		dex.DefineRPC(flow.DecideAsFinanceDirector, &dex.RPCOptions{
			Action: dex.DefineAction("Decide as finance director",
				dex.WhenAttributeMatches(ClaimStatus, dex.AttributeMatchEqual(StatusPendingFinanceDirector)),
				dex.ActionRequiresPermission("expense.finance-director.decide")),
			LockAttributes: lockStatus,
		}),
	}
}

// Decision is the input of both decision Actions.
type Decision struct {
	Approve   bool    `json:"approve"`
	Comment   *string `json:"comment,omitempty"`
	DecidedBy string  `json:"decidedBy"`
}

// DecisionNotAcceptedCode is the Worker-side status code of a decision that did not count.
// Callers recognise the rejection by WorkerError.Code; ordinary handler failures are codes.Unknown.
const DecisionNotAcceptedCode = codes.AlreadyExists

func decisionNotAccepted(role, status string) error {
	return grpcstatus.Error(DecisionNotAcceptedCode,
		"decision not accepted: the claim is no longer waiting for the "+role+" (status "+status+")")
}

// ---- Views -----------------------------------------------------------------

// dex:field attribute-key:employee value-type:string editable:false description:"Employee"
// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount in US cents"
// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	employee, err := optional(ctx, Employee)
	if err != nil {
		return nil, err
	}
	amount, err := optionalInt(ctx, AmountCents)
	if err != nil {
		return nil, err
	}
	payment, err := optional(ctx, PaymentNumber)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"employee":       employee,
		"amount-cents":   amount,
		"payment-number": payment,
	}}, nil
}

// dex:field attribute-key:claim-number value-type:string editable:false description:"Claim number" ui-slot:title
// dex:field attribute-key:claim-status value-type:string editable:false description:"Current claim status" ui-slot:status
// dex:field attribute-key:employee value-type:string editable:false description:"Employee"
// dex:field attribute-key:manager value-type:string editable:false description:"Manager"
// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount in US cents"
// dex:field attribute-key:description value-type:string editable:false description:"Description"
// dex:field attribute-key:pending-decider value-type:string editable:false description:"Waiting for decision from"
// dex:field attribute-key:decision-role value-type:string editable:false description:"Decision made by role"
// dex:field attribute-key:decision-by value-type:string editable:false description:"Decision made by"
// dex:field attribute-key:decision-comment value-type:string editable:false description:"Decision comment"
// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	number, err := optional(ctx, ClaimNumber)
	if err != nil {
		return nil, err
	}
	status, err := optional(ctx, ClaimStatus)
	if err != nil {
		return nil, err
	}
	employee, err := optional(ctx, Employee)
	if err != nil {
		return nil, err
	}
	manager, err := optional(ctx, Manager)
	if err != nil {
		return nil, err
	}
	amount, err := optionalInt(ctx, AmountCents)
	if err != nil {
		return nil, err
	}
	description, err := optional(ctx, Description)
	if err != nil {
		return nil, err
	}
	decider, err := optional(ctx, PendingDecider)
	if err != nil {
		return nil, err
	}
	role, err := optional(ctx, DecisionRole)
	if err != nil {
		return nil, err
	}
	by, err := optional(ctx, DecisionBy)
	if err != nil {
		return nil, err
	}
	comment, err := optional(ctx, DecisionComment)
	if err != nil {
		return nil, err
	}
	payment, err := optional(ctx, PaymentNumber)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-number":     number,
		"claim-status":     status,
		"employee":         employee,
		"manager":          manager,
		"amount-cents":     amount,
		"description":      description,
		"pending-decider":  decider,
		"decision-role":    role,
		"decision-by":      by,
		"decision-comment": comment,
		"payment-number":   payment,
	}}, nil
}

func optional(ctx dex.Context, attribute dex.Attribute[string]) (any, error) {
	value, err := attribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return value, nil
}

func optionalInt(ctx dex.Context, attribute dex.Attribute[int64]) (any, error) {
	value, err := attribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return value, nil
}

// ---- Decision Actions -------------------------------------------------------

// dex:input field-name:approve value-type:bool source:user required:true description:"Approve the claim"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
// dex:input field-name:decidedBy value-type:string source:user required:true description:"Manager making the decision"
func (*ExpenseClaimFlow) DecideAsManager(ctx dex.Context, decision Decision) (*dex.RPCResult[dex.None], error) {
	return recordDecision(ctx, decision, StatusPendingManager, RoleManager)
}

// dex:input field-name:approve value-type:bool source:user required:true description:"Approve the claim"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
// dex:input field-name:decidedBy value-type:string source:user required:true description:"Finance director making the decision"
func (*ExpenseClaimFlow) DecideAsFinanceDirector(ctx dex.Context, decision Decision) (*dex.RPCResult[dex.None], error) {
	return recordDecision(ctx, decision, StatusPendingFinanceDirector, RoleFinanceDirector)
}

// recordDecision runs under the claim-status lock. Of two concurrent decisions
// the first to take the lock changes the status; the second then finds the
// status no longer matches and is not accepted. A manager decision also loses
// once the claim has moved to the finance director.
func recordDecision(ctx dex.Context, decision Decision, expected, role string) (*dex.RPCResult[dex.None], error) {
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	if status != expected {
		return nil, decisionNotAccepted(role, status)
	}
	outcome := StatusRejected
	if decision.Approve {
		outcome = StatusApproved
	}
	comment := ""
	if decision.Comment != nil {
		comment = *decision.Comment
	}
	for _, write := range []error{
		ClaimStatus.Set(ctx, outcome),
		PendingDecider.Set(ctx, ""),
		DecisionRole.Set(ctx, role),
		DecisionBy.Set(ctx, decision.DecidedBy),
		DecisionComment.Set(ctx, comment),
		decisionMade.Publish(ctx, decisionSignal{Role: role}),
	} {
		if write != nil {
			return nil, write
		}
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// ---- Steps -------------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the claim and approve it automatically or ask the manager."
type submitClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (submitClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	for _, write := range []error{
		ClaimNumber.Set(ctx, claim.ClaimNumber),
		Employee.Set(ctx, claim.Employee),
		Manager.Set(ctx, claim.Manager),
		AmountCents.Set(ctx, claim.AmountCents),
		Description.Set(ctx, claim.Description),
	} {
		if write != nil {
			return nil, write
		}
	}
	if claim.AmountCents <= AutoApprovalLimitCents {
		for _, write := range []error{
			ClaimStatus.Set(ctx, StatusApproved),
			PendingDecider.Set(ctx, ""),
			DecisionRole.Set(ctx, RoleAutomatic),
		} {
			if write != nil {
				return nil, write
			}
		}
		return dex.GoTo(reimburseClaim{}, claim), nil
	}
	if err := ClaimStatus.Set(ctx, StatusPendingManager); err != nil {
		return nil, err
	}
	if err := PendingDecider.Set(ctx, claim.Manager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// dex:group group-id:manager-review group-label:"Manager review"
// dex:explanation text:"Wait for the manager's decision for three days, then hand the claim to the finance director."
type awaitManagerDecision struct {
	dex.StepDefaults
	deadline time.Duration
}

func (step awaitManagerDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(decisionMade.ForOne(), dex.Timer(step.deadline)), nil
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (awaitManagerDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	if status != StatusPendingManager {
		// A decision was accepted at the same moment the deadline passed.
		switch status {
		case StatusApproved:
			return dex.GoTo(reimburseClaim{}, claim), nil
		case StatusRejected:
			return dex.GracefulComplete(StatusRejected), nil
		}
		return dex.ForceFail("manager step woke in unexpected status " + status), nil
	}
	if err := ClaimStatus.Set(ctx, StatusPendingFinanceDirector); err != nil {
		return nil, err
	}
	if err := PendingDecider.Set(ctx, RoleFinanceDirector); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
}

// dex:group group-id:finance-director-review group-label:"Finance director review"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(decisionMade.ForOne()), nil
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	status, err := ClaimStatus.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch status {
	case StatusApproved:
		return dex.GoTo(reimburseClaim{}, claim), nil
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected), nil
	}
	return dex.ForceFail("finance director step woke in unexpected status " + status), nil
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Reimburse the employee through payroll with a reference derived from the claim number."
type reimburseClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll PayrollService
}

func (reimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    10 * time.Minute,
			TotalDuration:      24 * time.Hour,
		},
		// When the retry budget runs out the claim stays APPROVED and is tried again later.
		ExecuteFailure: dex.ProceedToOnExecuteFailure(pausePayrollRetry{}, nil),
	}
}

func (step reimburseClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	// The same reference on every attempt makes a retry after a timeout, or
	// after a lost response, the same payment.
	number, err := step.payroll.Reimburse(ctx, PayrollRequest{
		Reference:   PayrollReference(claim.ClaimNumber),
		Employee:    claim.Employee,
		AmountCents: claim.AmountCents,
	})
	if errors.Is(err, ErrPayrollRejected) {
		return dex.ForceFail("payroll rejected the reimbursement: " + err.Error()), nil
	}
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := PaymentNumber.Set(ctx, number); err != nil {
		return nil, err
	}
	if err := ClaimStatus.Set(ctx, StatusPaid); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(StatusPaid), nil
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Pause after payroll stayed unavailable, then try the reimbursement again."
type pausePayrollRetry struct {
	dex.StepDefaults
}

func (pausePayrollRetry) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(dex.Timer(payrollRetryPause)), nil
}

func (pausePayrollRetry) Execute(_ dex.Context, claim Claim) (*dex.StepDecision, error) {
	return dex.GoTo(reimburseClaim{}, claim), nil
}
