package claims

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// AutoApprovalLimitCents is the largest claim (500 USD) approved automatically.
const AutoApprovalLimitCents int64 = 500_00

// DefaultManagerDeadline is how long the manager has before the claim moves to
// the finance director.
const DefaultManagerDeadline = 3 * 24 * time.Hour

// Claim states, exposed through the Status attribute.
const (
	StatusPendingManager         = "PENDING_MANAGER"
	StatusPendingFinanceDirector = "PENDING_FINANCE_DIRECTOR"
	StatusApproved               = "APPROVED"
	StatusRejected               = "REJECTED"
	StatusPaid                   = "PAID"
)

// Deciding roles, recorded with each decision.
const (
	RoleManager         = "MANAGER"
	RoleFinanceDirector = "FINANCE_DIRECTOR"
	RoleAutomatic       = "AUTOMATIC"
)

// Decision values.
const (
	DecisionApprove = "APPROVE"
	DecisionReject  = "REJECT"
)

// RequiresHumanApproval is the routing rule, a plain function of the claim.
func RequiresHumanApproval(amountCents int64) bool { return amountCents > AutoApprovalLimitCents }

// FlowID is the stable Flow identity of a claim.
func FlowID(claimNumber string) string { return "expense-claim-" + claimNumber }

// PaymentReference is the payroll reference for a claim. It never changes, so
// every retry of the payment is the same payment.
func PaymentReference(claimNumber string) string { return "expense-claim-" + claimNumber }

// Claim is the start input. Amounts are in US cents.
type Claim struct {
	ClaimNumber string `json:"claimNumber"`
	EmployeeID  string `json:"employeeId"`
	ManagerID   string `json:"managerId"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}

// DecisionInput is a manager's or finance director's decision.
type DecisionInput struct {
	ActorID  string  `json:"actorId"`
	Decision string  `json:"decision"`
	Comment  *string `json:"comment,omitempty"`
}

// DecisionResult says whether the decision counted. A decision that did not
// count changed nothing.
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
	Status   string `json:"status"`
}

var (
	// dex:indexed-attribute attribute-key:claim-number index-key:keyword1 index-type:keyword value-type:string description:"Claim number"
	ClaimNumber = dex.DefineAttribute[string]("claim-number",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	// dex:indexed-attribute attribute-key:employee-id index-key:keyword2 index-type:keyword value-type:string description:"Employee"
	EmployeeID = dex.DefineAttribute[string]("employee-id",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))
	// dex:indexed-attribute attribute-key:manager-id index-key:keyword3 index-type:keyword value-type:string description:"Employee's manager"
	ManagerID = dex.DefineAttribute[string]("manager-id",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword3"}))
	// dex:indexed-attribute attribute-key:status index-key:keyword4 index-type:keyword value-type:string description:"Claim status"
	Status = dex.DefineAttribute[string]("status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword4"}))

	AmountCents     = dex.DefineAttribute[int64]("amount-cents")
	Description     = dex.DefineAttribute[string]("description")
	DecidedByRole   = dex.DefineAttribute[string]("decided-by-role")
	DecidedByActor  = dex.DefineAttribute[string]("decided-by-actor")
	DecisionComment = dex.DefineAttribute[string]("decision-comment")
	PaymentNumber   = dex.DefineAttribute[string]("payment-number")
	PaymentIssue    = dex.DefineAttribute[string]("payment-issue")

	// DecisionMade wakes the waiting Step after a decision is accepted. The
	// Status attribute, not this message, is the record.
	DecisionMade = dex.DefineChannel[string]("decision-made")
)

// ExpenseClaimFlow is one expense claim from submission to payment.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll           PayrollService
	financeDirectorID string
	managerDeadline   time.Duration
}

// NewExpenseClaimFlow builds the Flow. managerDeadline <= 0 uses 3 days.
func NewExpenseClaimFlow(payroll PayrollService, financeDirectorID string, managerDeadline time.Duration) *ExpenseClaimFlow {
	if managerDeadline <= 0 {
		managerDeadline = DefaultManagerDeadline
	}
	return &ExpenseClaimFlow{payroll: payroll, financeDirectorID: financeDirectorID, managerDeadline: managerDeadline}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(recordClaim{}),
		dex.DefineStep(awaitManagerDecision{deadline: flow.managerDeadline}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(reimburseEmployee{payroll: flow.payroll}),
		dex.DefineStep(recordReimbursementFailure{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			ClaimNumber, EmployeeID, ManagerID, Status, AmountCents, Description,
			DecidedByRole, DecidedByActor, DecisionComment, PaymentNumber, PaymentIssue,
		},
		Channels: []dex.ChannelDef{DecisionMade},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.DecideAsManager, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(Status)},
		}),
		dex.DefineRPC(flow.DecideAsFinanceDirector, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(Status)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// ---- Steps -----------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the claim and approve it automatically when it is 500 USD or less."
type recordClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (recordClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	if claim.ClaimNumber == "" || claim.EmployeeID == "" || claim.ManagerID == "" || claim.AmountCents <= 0 {
		return dex.ForceFail("invalid claim: number, employee, manager and a positive amount are required"), nil
	}
	for _, write := range []error{
		ClaimNumber.Set(ctx, claim.ClaimNumber),
		EmployeeID.Set(ctx, claim.EmployeeID),
		ManagerID.Set(ctx, claim.ManagerID),
		AmountCents.Set(ctx, claim.AmountCents),
		Description.Set(ctx, claim.Description),
	} {
		if write != nil {
			return nil, write
		}
	}
	if !RequiresHumanApproval(claim.AmountCents) {
		for _, write := range []error{
			Status.Set(ctx, StatusApproved),
			DecidedByRole.Set(ctx, RoleAutomatic),
		} {
			if write != nil {
				return nil, write
			}
		}
		return dex.GoTo(reimburseEmployee{}, claim), nil
	}
	if err := Status.Set(ctx, StatusPendingManager); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager's decision and hand the claim to the finance director when the deadline passes."
type awaitManagerDecision struct {
	dex.StepDefaults
	deadline time.Duration
}

func (step awaitManagerDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(DecisionMade.ForOne(), dex.Timer(step.deadline, dex.WithConditionID(ManagerDeadlineTimerID))), nil
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Status)}}
}

func (awaitManagerDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	// Under the Status lock, so it is ordered against every decision RPC.
	status, err := Status.Get(ctx)
	if err != nil {
		return nil, err
	}
	if status == StatusPendingManager {
		if !ctx.HasTimerFired() {
			return dex.ForceFail("woken without a decision or a deadline"), nil
		}
		if err := Status.Set(ctx, StatusPendingFinanceDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
	}
	switch status {
	case StatusApproved:
		return dex.GoTo(reimburseEmployee{}, claim), nil
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected), nil
	default:
		return dex.ForceFail("unexpected claim status after a decision: " + status), nil
	}
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(DecisionMade.ForOne()), nil
}

func (awaitFinanceDirectorDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Status)}}
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	status, err := Status.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch status {
	case StatusApproved:
		return dex.GoTo(reimburseEmployee{}, claim), nil
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected), nil
	default:
		return dex.ForceFail("unexpected claim status after a decision: " + status), nil
	}
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the employee through payroll exactly once, using a stable payment reference."
type reimburseEmployee struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll PayrollService
}

func (reimburseEmployee) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		// One payroll call is bounded; payroll outages of hours are ridden out
		// by retrying with the same reference for up to 14 days.
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    15 * time.Minute,
			TotalDuration:      14 * 24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordReimbursementFailure{}, nil),
	}
}

func (step reimburseEmployee) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	// A timeout after payroll paid is retried with this same reference, so it
	// is still one payment.
	number, err := step.payroll.Reimburse(ctx, PaymentReference(claim.ClaimNumber), claim.EmployeeID, claim.AmountCents)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := PaymentNumber.Set(ctx, number); err != nil {
		return nil, err
	}
	if err := Status.Set(ctx, StatusPaid); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(number), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Record that payroll could not be reached within the retry budget so an operator can act."
type recordReimbursementFailure struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (recordReimbursementFailure) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	detail := "payroll reimbursement failed"
	if failure := ctx.RecoveryError(); failure != nil {
		detail += ": " + failure.Detail
	}
	if err := PaymentIssue.Set(ctx, detail); err != nil {
		return nil, err
	}
	// The claim stays APPROVED. Retrying with the same reference is safe, so an
	// operator can restart the payment from Dex Web once payroll is back.
	return dex.ForceFail(fmt.Sprintf("claim %s approved but not paid: %s", claim.ClaimNumber, detail)), nil
}

// ---- Decision RPCs -----------------------------------------------------------

func (flow *ExpenseClaimFlow) DecideAsManager(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionResult], error) {
	return decide(ctx, RoleManager, StatusPendingManager, input, func(ctx dex.Context) (bool, error) {
		manager, err := ManagerID.Get(ctx)
		return err == nil && manager == input.ActorID, err
	})
}

func (flow *ExpenseClaimFlow) DecideAsFinanceDirector(ctx dex.Context, input DecisionInput) (*dex.RPCResult[DecisionResult], error) {
	return decide(ctx, RoleFinanceDirector, StatusPendingFinanceDirector, input, func(dex.Context) (bool, error) {
		return input.ActorID == flow.financeDirectorID, nil
	})
}

// decide runs under the Status lock, so of two simultaneous decisions exactly
// one finds the claim still pending and counts.
func decide(
	ctx dex.Context, role string, requiredStatus string, input DecisionInput,
	isAuthorized func(dex.Context) (bool, error),
) (*dex.RPCResult[DecisionResult], error) {
	status, err := Status.Get(ctx)
	if err != nil {
		return nil, err
	}
	reject := func(reason string) (*dex.RPCResult[DecisionResult], error) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: reason, Status: status}}, nil
	}
	if status != requiredStatus {
		return reject(fmt.Sprintf("not accepted: the claim is %s and is not waiting for a %s decision", status, role))
	}
	ok, err := isAuthorized(ctx)
	if err != nil {
		return nil, err
	}
	if !ok {
		return reject("not accepted: " + input.ActorID + " may not decide this claim as " + role)
	}
	var newStatus string
	switch strings.ToUpper(input.Decision) {
	case DecisionApprove:
		newStatus = StatusApproved
	case DecisionReject:
		newStatus = StatusRejected
	default:
		return reject("not accepted: decision must be APPROVE or REJECT")
	}
	writes := []error{
		Status.Set(ctx, newStatus),
		DecidedByRole.Set(ctx, role),
		DecidedByActor.Set(ctx, input.ActorID),
		DecisionMade.Publish(ctx, role),
	}
	if input.Comment != nil && *input.Comment != "" {
		writes = append(writes, DecisionComment.Set(ctx, *input.Comment))
	}
	for _, write := range writes {
		if write != nil {
			return nil, write
		}
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true, Status: newStatus}}, nil
}

// ---- Dex Web views -----------------------------------------------------------

// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount (US cents)"
// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
func (*ExpenseClaimFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	amount, err := optional(AmountCents.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optional(PaymentNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"amount-cents":   amount,
		"payment-number": payment,
	}}, nil
}

// dex:field attribute-key:claim-number value-type:string editable:false description:"Claim number" ui-slot:title
// dex:field attribute-key:status value-type:string editable:false description:"Status" ui-slot:status
// dex:field attribute-key:employee-id value-type:string editable:false description:"Employee"
// dex:field attribute-key:manager-id value-type:string editable:false description:"Manager"
// dex:field attribute-key:amount-cents value-type:int64 editable:false description:"Amount (US cents)"
// dex:field attribute-key:description value-type:string editable:false description:"Description"
// dex:field attribute-key:decided-by-role value-type:string editable:false description:"Decided by (role)"
// dex:field attribute-key:decided-by-actor value-type:string editable:false description:"Decided by"
// dex:field attribute-key:decision-comment value-type:string editable:false description:"Decision comment"
// dex:field attribute-key:payment-number value-type:string editable:false description:"Payroll payment number"
// dex:field attribute-key:payment-issue value-type:string editable:false description:"Payment issue"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	claimNumber, err := optional(ClaimNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	status, err := optional(Status.Get(ctx))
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
	role, err := optional(DecidedByRole.Get(ctx))
	if err != nil {
		return nil, err
	}
	actor, err := optional(DecidedByActor.Get(ctx))
	if err != nil {
		return nil, err
	}
	comment, err := optional(DecisionComment.Get(ctx))
	if err != nil {
		return nil, err
	}
	payment, err := optional(PaymentNumber.Get(ctx))
	if err != nil {
		return nil, err
	}
	issue, err := optional(PaymentIssue.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-number":     claimNumber,
		"status":           status,
		"employee-id":      employee,
		"manager-id":       manager,
		"amount-cents":     amount,
		"description":      description,
		"decided-by-role":  role,
		"decided-by-actor": actor,
		"decision-comment": comment,
		"payment-number":   payment,
		"payment-issue":    issue,
	}}, nil
}

// optional turns an unset Attribute into nil for a view.
func optional[T any](value T, err error) (any, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return value, nil
}

// RecordClaimStepType is the registered type of the start Step. A submitter
// waits for it to learn that the claim is recorded.
// ManagerDeadlineTimerID names the manager deadline Timer so operations and tests can skip it.
const ManagerDeadlineTimerID = "manager-deadline"

const RecordClaimStepType = "recordClaim"
