// Package claims implements the expense claim approval and reimbursement process.
package claims

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// AutoApprovalLimitUSD: claims of this amount or less are approved automatically.
	AutoApprovalLimitUSD = 500.0
	// ManagerDeadline: after this the claim moves to the finance director.
	ManagerDeadline = 3 * 24 * time.Hour

	StatusPendingManager = "pending_manager"
	StatusPendingFinance = "pending_finance_director"
	StatusApproved       = "approved"
	StatusRejected       = "rejected"
	StatusPaid           = "paid"
	// StatusPaymentFailed is reached only if payroll stayed unreachable for the whole retry budget (30 days).
	StatusPaymentFailed = "payment_failed"

	RoleManager         = "manager"
	RoleFinanceDirector = "finance_director"
	RoleSystem          = "system"
)

// ClaimInput is the start input of a claim.
type ClaimInput struct {
	ClaimNumber string  `json:"claim_number"`
	Employee    string  `json:"employee"`
	Manager     string  `json:"manager"`
	AmountUSD   float64 `json:"amount_usd"`
	Description string  `json:"description"`
}

// Decision records one counted decision.
type Decision struct {
	Role     string `json:"role"` // manager, finance_director or system (automatic)
	Actor    string `json:"actor,omitempty"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}

// ClaimState is the single durable record of the claim's current state.
type ClaimState struct {
	Claim         ClaimInput `json:"claim"`
	Status        string     `json:"status"`
	Decision      *Decision  `json:"decision,omitempty"`
	PaymentNumber string     `json:"payment_number,omitempty"`
}

// AwaitingRole says who has to decide the claim now ("" when nobody).
func (s ClaimState) AwaitingRole() string {
	switch s.Status {
	case StatusPendingManager:
		return RoleManager
	case StatusPendingFinance:
		return RoleFinanceDirector
	}
	return ""
}

// DecisionRequest is submitted by the manager or the finance director.
type DecisionRequest struct {
	Role     string `json:"role"`
	Actor    string `json:"actor,omitempty"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}

// DecisionResult tells the caller whether its decision was the one that counted.
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
	Status   string `json:"status"`
}

var ClaimStateAttr = dex.DefineAttribute[ClaimState]("claim-state")

// PayrollClient pays through the payroll service.
type PayrollClient struct {
	BaseURL string
	HTTP    *http.Client
}

func (p *PayrollClient) Pay(ctx context.Context, reference string, c ClaimInput) (string, error) {
	body, _ := json.Marshal(map[string]any{
		"reference": reference, "claim_number": c.ClaimNumber,
		"employee": c.Employee, "amount_usd": c.AmountUSD,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.BaseURL+"/payroll/payments", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := p.HTTP.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		// 503 (nothing applied) and 504 (applied, reply lost) are both safe to repeat with the same reference.
		return "", fmt.Errorf("payroll returned %d: %s", resp.StatusCode, string(data))
	}
	var out struct {
		PaymentNumber string `json:"payment_number"`
	}
	if err := json.Unmarshal(data, &out); err != nil || out.PaymentNumber == "" {
		return "", fmt.Errorf("payroll returned an unreadable reply: %s", string(data))
	}
	return out.PaymentNumber, nil
}

// ExpenseClaimFlow is one claim from submission to payment. Flow ID = FlowID(claim number).
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *PayrollClient
}

func NewExpenseClaimFlow(payroll *PayrollClient) *ExpenseClaimFlow {
	return &ExpenseClaimFlow{payroll: payroll}
}

// FlowID is the business identity of a claim's Flow.
func FlowID(claimNumber string) string { return "expense-claim-" + claimNumber }

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(registerClaim{}),
		dex.DefineStep(awaitManagerDecision{}),
		dex.DefineStep(payClaim{payroll: f.payroll}),
		dex.DefineStep(recordPayment{}),
		dex.DefineStep(recordPaymentFailure{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ClaimStateAttr}}
}

func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.DecideClaim, &dex.RPCOptions{
			// One lock shared with the escalation Step: exactly one decision (or escalation) wins.
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStateAttr)},
		}),
	}
}

// DecideClaim accepts the first valid decision from the role currently responsible; any other is refused.
func (*ExpenseClaimFlow) DecideClaim(ctx dex.Context, req DecisionRequest) (*dex.RPCResult[DecisionResult], error) {
	state, err := ClaimStateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	refuse := func(reason string) (*dex.RPCResult[DecisionResult], error) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: false, Reason: reason, Status: state.Status}}, nil
	}
	if req.Role != RoleManager && req.Role != RoleFinanceDirector {
		return refuse("role must be manager or finance_director")
	}
	awaiting := state.AwaitingRole()
	if awaiting == "" {
		return refuse("claim is already " + state.Status + "; decision not accepted")
	}
	if awaiting != req.Role {
		return refuse("claim is waiting for the " + awaiting + "; decision from the " + req.Role + " not accepted")
	}
	state.Decision = &Decision{Role: req.Role, Actor: req.Actor, Approved: req.Approved, Comment: req.Comment}
	result := &dex.RPCResult[DecisionResult]{}
	if req.Approved {
		state.Status = StatusApproved
		result.NextSteps = []dex.StepMovement{dex.MovementOf(payClaim{}, state.Claim)}
	} else {
		state.Status = StatusRejected
	}
	if err := ClaimStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	result.Output = DecisionResult{Accepted: true, Status: state.Status}
	return result.CancelSteps(awaitManagerDecision{}), nil
}

// dex:group Submission
// dex:explanation text:"Records the claim and approves it automatically at 500 USD or less, otherwise asks the manager."
type registerClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (registerClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	state := ClaimState{Claim: claim}
	if claim.AmountUSD <= AutoApprovalLimitUSD {
		state.Status = StatusApproved
		state.Decision = &Decision{Role: RoleSystem, Approved: true, Comment: "automatic approval"}
		if err := ClaimStateAttr.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(payClaim{}, claim), nil
	}
	state.Status = StatusPendingManager
	if err := ClaimStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// dex:group Approval
// dex:explanation text:"Gives the manager three days, then moves the claim to the finance director, who has no deadline."
type awaitManagerDecision struct {
	dex.StepDefaults
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ ClaimInput) (*dex.Wait, error) {
	return dex.Until(dex.Timer(ManagerDeadline)), nil
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStateAttr)}}
}

func (awaitManagerDecision) Execute(ctx dex.Context, _ ClaimInput) (*dex.StepDecision, error) {
	state, err := ClaimStateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Status != StatusPendingManager { // the manager decided first
		return dex.DeadEnd(), nil
	}
	state.Status = StatusPendingFinance
	if err := ClaimStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil // the finance director decides through DecideClaim, no deadline
}

// dex:group Reimbursement
// dex:explanation text:"Pays the approved claim through payroll with a fixed reference, retrying until payroll answers."
type payClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
	payroll *PayrollClient
}

func (payClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    2 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    5 * time.Minute,
			TotalDuration:      30 * 24 * time.Hour, // payroll can be down for hours
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordPaymentFailure{}, nil),
	}
}

func (s payClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	// The reference derives from the claim number only, so every retry and overlapping attempt is the same payment.
	number, err := s.payroll.Pay(ctx, "expense-claim-"+claim.ClaimNumber, claim)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordPayment{}, number), nil
}

// dex:group Reimbursement
// dex:explanation text:"Stores the payroll payment number and marks the claim paid."
type recordPayment struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (recordPayment) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStateAttr)}}
}

func (recordPayment) Execute(ctx dex.Context, paymentNumber string) (*dex.StepDecision, error) {
	state, err := ClaimStateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Status = StatusPaid
	state.PaymentNumber = paymentNumber
	if err := ClaimStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group Reimbursement
// dex:explanation text:"Marks the claim payment_failed when payroll stayed unreachable for the whole retry budget."
type recordPaymentFailure struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (recordPaymentFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimStateAttr)}}
}

func (recordPaymentFailure) Execute(ctx dex.Context, _ ClaimInput) (*dex.StepDecision, error) {
	state, err := ClaimStateAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Status = StatusPaymentFailed
	if err := ClaimStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
