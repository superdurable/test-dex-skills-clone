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

var (
	// ClaimState is the single source of truth for the claim's state. Every writer locks it.
	ClaimState = dex.DefineAttribute[ClaimView]("claim-state")
	// DecisionWake wakes the waiting Step after an accepted decision.
	DecisionWake = dex.DefineChannel[string]("decision-wake")
)

// DefaultEscalationAfter is how long the manager has before the claim moves to the finance director.
const DefaultEscalationAfter = 72 * time.Hour

// PayrollClient pays reimbursements. Calls with the same reference are one payment.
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
		// 503, 504 (paid but timed out) and anything else: retry with the same reference.
		return "", fmt.Errorf("payroll returned %d: %s", resp.StatusCode, string(data))
	}
	var out struct {
		PaymentNumber string `json:"payment_number"`
	}
	if err := json.Unmarshal(data, &out); err != nil || out.PaymentNumber == "" {
		return "", fmt.Errorf("payroll gave an unreadable answer: %s", string(data))
	}
	return out.PaymentNumber, nil
}

// ExpenseClaimFlow is one expense claim; its Flow ID is the claim number.
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll         *PayrollClient
	escalationAfter time.Duration
}

func NewExpenseClaimFlow(payroll *PayrollClient, escalationAfter time.Duration) *ExpenseClaimFlow {
	if escalationAfter <= 0 {
		escalationAfter = DefaultEscalationAfter
	}
	return &ExpenseClaimFlow{payroll: payroll, escalationAfter: escalationAfter}
}

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(evaluateClaim{}),
		dex.DefineStep(awaitManagerDecision{escalationAfter: f.escalationAfter}),
		dex.DefineStep(awaitFinanceDirectorDecision{}),
		dex.DefineStep(payReimbursement{payroll: f.payroll}),
		dex.DefineStep(recordPayment{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ClaimState},
		Channels:   []dex.ChannelDef{DecisionWake},
	}
}

func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.SubmitDecision, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)},
		}),
	}
}

// SubmitDecision records a manager or finance director decision when it is the one that counts.
// It holds the claim-state lock, so concurrent decisions are serialized: the first counts and
// every later one is answered "not accepted". It makes no external call.
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, in DecisionInput) (*dex.RPCResult[DecisionOutput], error) {
	view, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	reject := func(reason string) (*dex.RPCResult[DecisionOutput], error) {
		return &dex.RPCResult[DecisionOutput]{Output: DecisionOutput{Accepted: false, Reason: reason, State: view}}, nil
	}
	if in.Source != SourceManager && in.Source != SourceFinanceDirector {
		return reject("source must be manager or finance_director")
	}
	if in.Decider == "" {
		return reject("decider is required")
	}
	if view.AwaitingDecider == "" {
		return reject("decision not accepted: claim is already " + view.Status)
	}
	if in.Source != view.AwaitingDecider {
		return reject(fmt.Sprintf("decision not accepted: the claim is now with the %s", view.AwaitingDecider))
	}
	if in.Source == SourceManager && in.Decider != view.Claim.Manager {
		return reject("decision not accepted: only the employee's manager may decide at this stage")
	}
	view.Decision = &DecisionRecord{Source: in.Source, Decider: in.Decider, Approved: in.Approved, Comment: in.Comment}
	view.AwaitingDecider = ""
	if in.Approved {
		view.Status = StatusApproved
	} else {
		view.Status = StatusRejected
	}
	if err := ClaimState.Set(ctx, view); err != nil {
		return nil, err
	}
	if err := DecisionWake.Publish(ctx, in.Source); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionOutput]{Output: DecisionOutput{Accepted: true, State: view}}, nil
}

func lockState() []dex.AttributeLock { return []dex.AttributeLock{dex.LockAttribute(ClaimState)} }

// routeAfterDecision moves on according to the committed claim state.
func routeAfterDecision(view ClaimView) *dex.StepDecision {
	switch view.Status {
	case StatusApproved:
		return dex.GoTo(payReimbursement{}, view.Claim)
	case StatusRejected:
		return dex.GracefulComplete(StatusRejected)
	}
	return nil
}

// Approves claims of 500 USD or less automatically and sends larger claims to the employee's manager.
type evaluateClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (evaluateClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

func (evaluateClaim) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	view := ClaimView{Claim: claim}
	if claim.AmountUSD <= AutoApprovalLimitUSD {
		view.Status = StatusApproved
		view.Decision = &DecisionRecord{Source: SourceSystem, Decider: "auto-approval", Approved: true,
			Comment: "amount within automatic approval limit"}
		if err := ClaimState.Set(ctx, view); err != nil {
			return nil, err
		}
		return dex.GoTo(payReimbursement{}, claim), nil
	}
	view.Status = StatusAwaitingManager
	view.AwaitingDecider = SourceManager
	if err := ClaimState.Set(ctx, view); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, claim), nil
}

// Waits for the manager's decision and escalates to the finance director after the deadline.
type awaitManagerDecision struct {
	dex.StepDefaults
	escalationAfter time.Duration
}

func (s awaitManagerDecision) WaitFor(_ dex.Context, _ ClaimInput) (*dex.Wait, error) {
	return dex.AnyOf(DecisionWake.ForOne(), dex.Timer(s.escalationAfter)), nil
}

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

// Execute shares the claim-state lock with SubmitDecision, so a manager decision accepted
// before the escalation is applied wins, and one after it is refused.
func (awaitManagerDecision) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	view, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if next := routeAfterDecision(view); next != nil {
		return next, nil
	}
	view.Status = StatusAwaitingFinance
	view.AwaitingDecider = SourceFinanceDirector
	if err := ClaimState.Set(ctx, view); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
}

// Waits without a deadline for the finance director's decision.
type awaitFinanceDirectorDecision struct {
	dex.StepDefaults
}

func (awaitFinanceDirectorDecision) WaitFor(_ dex.Context, _ ClaimInput) (*dex.Wait, error) {
	return dex.Until(DecisionWake.ForOne()), nil
}

func (awaitFinanceDirectorDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

func (awaitFinanceDirectorDecision) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	view, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if next := routeAfterDecision(view); next != nil {
		return next, nil
	}
	return dex.GoTo(awaitFinanceDirectorDecision{}, claim), nil
}

// PaymentRecord carries the payroll payment number to the recording Step.
type PaymentRecord struct {
	PaymentNumber string `json:"payment_number"`
}

// Reimburses the approved claim through the payroll service, once, using the claim number as the payment reference.
type payReimbursement struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
	payroll *PayrollClient
}

func (payReimbursement) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		// Payroll can be down for hours: keep retrying for up to 30 days.
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    5 * time.Minute,
			TotalDuration:      30 * 24 * time.Hour,
		},
	}
}

func (s payReimbursement) Execute(ctx dex.Context, claim ClaimInput) (*dex.StepDecision, error) {
	// The reference depends only on the claim number, so every retry, timeout-after-pay
	// repeat, or re-run is the same payment at payroll.
	reference := "expense-claim-" + claim.ClaimNumber
	number, err := s.payroll.Pay(ctx, reference, claim)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordPayment{}, PaymentRecord{PaymentNumber: number}), nil
}

// Stores the payroll payment number and marks the claim paid.
type recordPayment struct {
	dex.StepDefaultsNoWaitFor[PaymentRecord]
}

func (recordPayment) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockState()}
}

func (recordPayment) Execute(ctx dex.Context, p PaymentRecord) (*dex.StepDecision, error) {
	view, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	view.Status = StatusPaid
	view.PaymentNumber = p.PaymentNumber
	if err := ClaimState.Set(ctx, view); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(p.PaymentNumber), nil
}
