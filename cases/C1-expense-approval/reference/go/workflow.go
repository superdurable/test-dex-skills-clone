// Package expenseclaims approves an expense claim (automatically, by the manager, or by the
// finance director) and pays it once.
package expenseclaims

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	AutoApprovalLimitUSD       = 500.00
	ManagerDecisionDeadline    = 3 * 24 * time.Hour
	AwaitingManager            = "awaiting-manager"
	AwaitingFinanceDirector    = "awaiting-finance-director"
	DeciderManager             = "manager"
	DeciderFinanceDirector     = "finance-director"
	notAwaitingDeciderErrorTyp = "expenseclaims.ClaimNotAwaitingDeciderError"
)

// ClaimNotAwaitingDeciderError refuses a decision from someone who is not the current decider.
type ClaimNotAwaitingDeciderError struct{ Decider string }

func (err ClaimNotAwaitingDeciderError) Error() string {
	return "this claim is not waiting for a decision from the " + err.Decider
}

var (
	ClaimStatus     = dex.DefineAttribute[string]("claim-status")
	PaymentNumber   = dex.DefineAttribute[string]("payment-number")
	DecisionComment = dex.DefineAttribute[string]("decision-comment")
	claimDecisions  = dex.DefineChannel[ClaimDecision]("claim-decisions")
)

type ExpenseClaim struct {
	ClaimNumber string  `json:"claimNumber"`
	Employee    string  `json:"employee"`
	Manager     string  `json:"manager"`
	AmountUSD   float64 `json:"amountUsd"`
	Description string  `json:"description"`
}

type ClaimDecisionRequest struct {
	Decider string `json:"decider"`
	Comment string `json:"comment,omitempty"`
}

type ClaimDecision struct {
	Approved bool   `json:"approved"`
	Decider  string `json:"decider"`
	Comment  string `json:"comment"`
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Approve small claims automatically and send larger ones to the manager."
type CheckClaim struct {
	dex.StepDefaultsNoWaitFor[ExpenseClaim]
}

func (CheckClaim) Execute(ctx dex.Context, claim ExpenseClaim) (*dex.StepDecision, error) {
	if claim.AmountUSD <= AutoApprovalLimitUSD {
		if err := ClaimStatus.Set(ctx, "approved"); err != nil {
			return nil, err
		}
		return dex.GoTo(ReimburseClaim{}, claim), nil
	}
	if err := ClaimStatus.Set(ctx, AwaitingManager); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitManagerDecision{}, claim), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager's decision, or escalate after 3 days."
type AwaitManagerDecision struct {
	dex.StepDefaults
}

// GetStepOptions locks the status so this Execute is ordered against the decision RPCs.
func (AwaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}}
}

func (AwaitManagerDecision) WaitFor(dex.Context, ExpenseClaim) (*dex.Wait, error) {
	return dex.AnyOf(claimDecisions.ForOne(), dex.Timer(ManagerDecisionDeadline)), nil
}

func (AwaitManagerDecision) Execute(ctx dex.Context, claim ExpenseClaim) (*dex.StepDecision, error) {
	if ctx.HasTimerFired() {
		status, err := ClaimStatus.Get(ctx)
		if err != nil {
			return nil, err
		}
		if status != AwaitingManager {
			// A decision was accepted just as the deadline passed; take it from the Channel.
			return dex.GoTo(AwaitManagerDecision{}, claim), nil
		}
		if err := ClaimStatus.Set(ctx, AwaitingFinanceDirector); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitDirectorDecision{}, claim), nil
	}
	decision, err := takeDecision(ctx)
	if err != nil {
		return nil, err
	}
	if err := DecisionComment.Set(ctx, decision.Comment); err != nil {
		return nil, err
	}
	if decision.Approved {
		return dex.GoTo(ReimburseClaim{}, claim), nil
	}
	return dex.GoTo(CloseRejectedClaim{}, claim), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the finance director's decision, with no deadline."
type AwaitDirectorDecision struct {
	dex.StepDefaults
}

func (AwaitDirectorDecision) WaitFor(dex.Context, ExpenseClaim) (*dex.Wait, error) {
	return dex.Until(claimDecisions.ForOne()), nil
}

func (AwaitDirectorDecision) Execute(ctx dex.Context, claim ExpenseClaim) (*dex.StepDecision, error) {
	decision, err := takeDecision(ctx)
	if err != nil {
		return nil, err
	}
	if err := DecisionComment.Set(ctx, decision.Comment); err != nil {
		return nil, err
	}
	if decision.Approved {
		return dex.GoTo(ReimburseClaim{}, claim), nil
	}
	return dex.GoTo(CloseRejectedClaim{}, claim), nil
}

// takeDecision returns the one decision the wait consumed, or an error when there is not exactly one.
func takeDecision(ctx dex.Context) (ClaimDecision, error) {
	decisions, err := claimDecisions.GetConditionResults(ctx)
	if err != nil {
		return ClaimDecision{}, err
	}
	if len(decisions) != 1 {
		return ClaimDecision{}, fmt.Errorf("expected one claim decision, got %d", len(decisions))
	}
	return decisions[0], nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse the claim through payroll, once per claim."
type ReimburseClaim struct {
	dex.StepDefaultsNoWaitFor[ExpenseClaim]
	payroll *FakePayrollService
}

// GetStepOptions keeps trying for a day, because payroll can be down for hours.
func (ReimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    30 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    30 * time.Minute,
			TotalDuration:      24 * time.Hour,
		},
	}
}

func (step ReimburseClaim) Execute(ctx dex.Context, claim ExpenseClaim) (*dex.StepDecision, error) {
	issued, err := step.payroll.Reimburse(claim.ClaimNumber, claim.AmountUSD, "reimburse-"+ctx.FlowID())
	if err != nil {
		return nil, err
	}
	if err := PaymentNumber.Set(ctx, issued); err != nil {
		return nil, err
	}
	if err := ClaimStatus.Set(ctx, "paid"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete("paid"), nil
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Close a rejected claim."
type CloseRejectedClaim struct {
	dex.StepDefaultsNoWaitFor[ExpenseClaim]
}

func (CloseRejectedClaim) Execute(dex.Context, ExpenseClaim) (*dex.StepDecision, error) {
	return dex.GracefulComplete("rejected"), nil
}

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *FakePayrollService
}

func NewExpenseClaimFlow(payroll *FakePayrollService) *ExpenseClaimFlow {
	if payroll == nil {
		panic("expense claim: payroll is required")
	}
	return &ExpenseClaimFlow{payroll: payroll}
}

func (flow *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(CheckClaim{}),
		dex.DefineStep(AwaitManagerDecision{}),
		dex.DefineStep(AwaitDirectorDecision{}),
		dex.DefineStep(ReimburseClaim{payroll: flow.payroll}),
		dex.DefineStep(CloseRejectedClaim{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ClaimStatus, PaymentNumber, DecisionComment},
		Channels:   []dex.ChannelDef{claimDecisions},
	}
}

func (flow *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	statusLock := []dex.AttributeLock{dex.LockAttribute(ClaimStatus)}
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.ApproveClaim, &dex.RPCOptions{LockAttributes: statusLock}),
		dex.DefineRPC(flow.RejectClaim, &dex.RPCOptions{LockAttributes: statusLock}),
	}
}

// GetDexSummary is the FDG 2.0 summary view: the claim status.
// dex:field attribute-key:claim-status value-type:string editable:false description:"Claim status"
func (*ExpenseClaimFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	values, err := readViewAttributes(ctx, ClaimStatus)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-status": values[ClaimStatus.AttributeName()],
	}}, nil
}

// GetDexDisplay is the FDG 2.0 detail view: status, payment number, and decision comment.
// dex:field attribute-key:claim-status value-type:string description:"Claim status" editable:false ui-slot:status
// dex:field attribute-key:payment-number value-type:string description:"Payment number" editable:false
// dex:field attribute-key:decision-comment value-type:string description:"Decision comment" editable:false
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	values, err := readViewAttributes(ctx, ClaimStatus, PaymentNumber, DecisionComment)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"claim-status":     values[ClaimStatus.AttributeName()],
		"payment-number":   values[PaymentNumber.AttributeName()],
		"decision-comment": values[DecisionComment.AttributeName()],
	}}, nil
}

// readViewAttributes returns each Attribute by name; an unset one reads as nil.
func readViewAttributes(ctx dex.Context, attributes ...dex.Attribute[string]) (map[string]any, error) {
	output := make(map[string]any, len(attributes))
	for _, attribute := range attributes {
		value, err := attribute.Get(ctx)
		var notFound *dex.AttributeNotFoundError
		switch {
		case errors.As(err, &notFound):
			output[attribute.AttributeName()] = nil
		case err != nil:
			return nil, err
		default:
			output[attribute.AttributeName()] = value
		}
	}
	return output, nil
}

func (*ExpenseClaimFlow) ApproveClaim(ctx dex.Context, input ClaimDecisionRequest) (*dex.RPCResult[dex.None], error) {
	return recordDecision(ctx, input, true)
}

func (*ExpenseClaimFlow) RejectClaim(ctx dex.Context, input ClaimDecisionRequest) (*dex.RPCResult[dex.None], error) {
	return recordDecision(ctx, input, false)
}

func recordDecision(ctx dex.Context, input ClaimDecisionRequest, approved bool) (*dex.RPCResult[dex.None], error) {
	expected := AwaitingFinanceDirector
	if input.Decider == DeciderManager {
		expected = AwaitingManager
	}
	status, err := ClaimStatus.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return nil, err
	}
	if status != expected {
		return nil, ClaimNotAwaitingDeciderError{Decider: input.Decider}
	}
	decided := "rejected"
	if approved {
		decided = "approved"
	}
	if err := ClaimStatus.Set(ctx, decided); err != nil {
		return nil, err
	}
	decision := ClaimDecision{Approved: approved, Decider: input.Decider, Comment: strings.TrimSpace(input.Comment)}
	if err := claimDecisions.Publish(ctx, decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
