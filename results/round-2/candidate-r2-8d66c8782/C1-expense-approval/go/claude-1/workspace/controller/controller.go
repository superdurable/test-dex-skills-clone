// Package controller is the minimal boundary between users and the expense claim Flow:
// it starts claims, triggers every user action, and reads claim state.
package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"expenseclaims/claims"
)

var ErrClaimConflict = errors.New("a different claim already uses this claim number")

// ClaimView is what employees, managers and the finance director see.
type ClaimView struct {
	ClaimNumber    string           `json:"claimNumber"`
	Employee       string           `json:"employee"`
	Manager        string           `json:"manager"`
	AmountCents    int64            `json:"amountUsdCents"`
	Description    string           `json:"description"`
	Status         string           `json:"status"`
	PendingDecider string           `json:"pendingDecider,omitempty"`
	Decision       *claims.Decision `json:"decision,omitempty"`
	PaymentNumber  string           `json:"payrollPaymentNumber,omitempty"`
}

type Controller struct {
	client *dex.Client
	flow   *claims.ExpenseClaimFlow
}

func New(client *dex.Client, flow *claims.ExpenseClaimFlow) *Controller {
	return &Controller{client: client, flow: flow}
}

func flowID(claimNumber string) string { return "expense-claim-" + claimNumber }

// SubmitClaim starts the claim and returns once its first decision (automatic approval or
// routing to the manager) is durably recorded. Repeating the same submission is safe.
func (c *Controller) SubmitClaim(ctx context.Context, claim claims.ClaimInput) (ClaimView, error) {
	body, err := json.Marshal(claim)
	if err != nil {
		return ClaimView{}, err
	}
	sum := sha256.Sum256(body)
	requestID := "submit-" + hex.EncodeToString(sum[:])
	id := flowID(claim.ClaimNumber)
	_, err = c.client.StartFlow(ctx, c.flow, id, claim, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return ClaimView{}, ErrClaimConflict
	}
	if err != nil {
		return ClaimView{}, err
	}
	err = c.client.WaitForStepCompletion(ctx, id, dex.StepExecutionID{StepType: "evaluateClaim"},
		dex.WaitForStepCompletionOptions{RequestTimeout: 30 * time.Second})
	if err != nil {
		return ClaimView{}, err
	}
	return c.GetClaim(ctx, claim.ClaimNumber)
}

// Decide submits a manager or finance director decision. A decision that does not count
// comes back with Accepted=false and a reason; it is not an error.
func (c *Controller) Decide(ctx context.Context, claimNumber string, request claims.DecisionRequest) (claims.DecisionReceipt, error) {
	var receipt claims.DecisionReceipt
	for attempt := 0; ; attempt++ {
		err := c.client.InvokeRPC(ctx, flowID(claimNumber), c.flow.SubmitClaimDecision, request, &receipt)
		var conflict *dex.RPCLockConflictError
		if errors.As(err, &conflict) && attempt < 20 {
			select { // another decision is being admitted right now; look again
			case <-time.After(50 * time.Millisecond):
				continue
			case <-ctx.Done():
				return claims.DecisionReceipt{}, ctx.Err()
			}
		}
		var notActive *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if errors.As(err, &notActive) || errors.As(err, &closing) {
			return claims.DecisionReceipt{Reason: "the claim is closed: a decision was already accepted, or it does not exist"}, nil
		}
		if err != nil {
			return claims.DecisionReceipt{}, err
		}
		return receipt, nil
	}
}

// RetryReimbursement is the finance operator's action after automatic payroll retries ran out.
func (c *Controller) RetryReimbursement(ctx context.Context, claimNumber, operator string) error {
	return c.client.InvokeRPC(ctx, flowID(claimNumber), c.flow.RequestPayrollRetry,
		claims.RetryRequest{RequestedBy: operator}, nil)
}

// GetClaim reads the committed state, including closed claims.
func (c *Controller) GetClaim(ctx context.Context, claimNumber string) (ClaimView, error) {
	var (
		claim    claims.ClaimInput
		status   string
		decider  string
		decision claims.Decision
		payment  string
	)
	reads, err := c.client.GetAttributes(ctx, flowID(claimNumber),
		dex.ReadAttribute(claims.ClaimRecord, &claim),
		dex.ReadAttribute(claims.ClaimStatus, &status),
		dex.ReadAttribute(claims.PendingDecider, &decider),
		dex.ReadAttribute(claims.ClaimDecision, &decision),
		dex.ReadAttribute(claims.PayrollPayment, &payment),
	)
	if err != nil {
		return ClaimView{}, err
	}
	view := ClaimView{
		ClaimNumber: claimNumber, Employee: claim.Employee, Manager: claim.Manager,
		AmountCents: claim.AmountCents, Description: claim.Description,
		Status: status, PendingDecider: decider, PaymentNumber: payment,
	}
	if view.Status == "" {
		view.Status = "SUBMITTED"
	}
	if reads.IsSet(claims.ClaimDecision) {
		view.Decision = &decision
	}
	return view, nil
}
