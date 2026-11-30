// Package claims implements the expense claim reimbursement process on Dex.
package claims

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	AutoApprovalLimitUSD = 500.0

	RoleManager         = "manager"
	RoleFinanceDirector = "finance_director"

	StatusPendingManager  = "pending_manager"
	StatusPendingDirector = "pending_finance_director"
	StatusApproved        = "approved"
	StatusRejected        = "rejected"
	StatusPaid            = "paid"

	// Internal admission gate values (guarded by a lock).
	gateManager         = "manager"
	gateManagerDecided  = "manager-decided"
	gateDirector        = "director"
	gateDirectorDecided = "director-decided"
	gateNone            = "none" // auto approved / no decision wanted
)

// ManagerDeadline is how long the manager has before the claim escalates.
// EXPENSE_MANAGER_DEADLINE (a Go duration) overrides the 72h default for testing.
func ManagerDeadline() time.Duration {
	if v := os.Getenv("EXPENSE_MANAGER_DEADLINE"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return 72 * time.Hour
}

type Claim struct {
	ClaimNumber string  `json:"claimNumber"`
	Employee    string  `json:"employee"`
	Manager     string  `json:"manager"`
	AmountUSD   float64 `json:"amountUsd"`
	Description string  `json:"description"`
}

type Decision struct {
	Role    string `json:"role"` // manager or finance_director
	Actor   string `json:"actor"`
	Approve bool   `json:"approve"`
	Comment string `json:"comment,omitempty"`
}

// DecisionResult tells the caller whether its decision counted.
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type View struct {
	Claim
	Status         string     `json:"status"`
	PendingDecider string     `json:"pendingDecider,omitempty"` // who has to decide now
	PendingRole    string     `json:"pendingRole,omitempty"`
	AutoApproved   bool       `json:"autoApproved"`
	Decisions      []Decision `json:"decisions"`
	PaymentNumber  string     `json:"paymentNumber,omitempty"`
}

var (
	ViewAttr = dex.DefineAttribute[View]("claim-view")
	// GateAttr serializes decision admission against the escalation timer.
	GateAttr          = dex.DefineAttribute[string]("decision-gate")
	ManagerDecisions  = dex.DefineChannel[Decision]("manager-decisions")
	DirectorDecisions = dex.DefineChannel[Decision]("director-decisions")
)

// PayrollClient calls the payroll service.
type PayrollClient struct {
	BaseURL string
	HTTP    *http.Client
}

func (p *PayrollClient) Pay(ctx context.Context, reference string, c Claim) (string, error) {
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
		return "", err // unknown outcome: safe to repeat with the same reference
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("payroll returned %d: %s", resp.StatusCode, string(data))
	}
	var out struct {
		PaymentNumber string `json:"payment_number"`
	}
	if err := json.Unmarshal(data, &out); err != nil || out.PaymentNumber == "" {
		return "", fmt.Errorf("payroll response unusable: %s", string(data))
	}
	return out.PaymentNumber, nil
}

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll *PayrollClient
}

func NewExpenseClaimFlow(p *PayrollClient) *ExpenseClaimFlow { return &ExpenseClaimFlow{payroll: p} }

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(submitClaim{}),
		dex.DefineStep(awaitManagerDecision{}),
		dex.DefineStep(awaitDirectorDecision{}),
		dex.DefineStep(payClaim{payroll: f.payroll}),
		dex.DefineStep(waitForPayroll{}),
	}
}

func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ViewAttr, GateAttr},
		Channels:   []dex.ChannelDef{ManagerDecisions, DirectorDecisions},
	}
}

func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.SubmitDecision, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(GateAttr)},
		}),
		dex.DefineRPC(f.GetClaim, nil),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

// SubmitDecision admits at most one decision per decision stage. The gate lock
// orders concurrent deciders and the escalation timer.
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	reject := func(reason string) (*dex.RPCResult[DecisionResult], error) {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: false, Reason: reason}}, nil
	}
	if d.Role != RoleManager && d.Role != RoleFinanceDirector {
		return reject("role must be manager or finance_director")
	}
	if d.Actor == "" {
		return reject("actor is required")
	}
	gate, err := GateAttr.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return reject("claim is not ready for decisions")
	}
	if err != nil {
		return nil, err
	}
	view, err := ViewAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch gate {
	case gateManager:
		if d.Role != RoleManager {
			return reject("the manager must decide this claim first")
		}
		if d.Actor != view.Manager {
			return reject("only the employee's manager may decide as manager")
		}
		if err := GateAttr.Set(ctx, gateManagerDecided); err != nil {
			return nil, err
		}
		if err := ManagerDecisions.Publish(ctx, d); err != nil {
			return nil, err
		}
	case gateDirector:
		if d.Role != RoleFinanceDirector {
			return reject("the manager's window has closed; only the finance director may decide")
		}
		if err := GateAttr.Set(ctx, gateDirectorDecided); err != nil {
			return nil, err
		}
		if err := DirectorDecisions.Publish(ctx, d); err != nil {
			return nil, err
		}
	case gateManagerDecided, gateDirectorDecided:
		return reject("another decision was already accepted for this claim")
	default:
		return reject("claim does not need a decision")
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}

func (*ExpenseClaimFlow) GetClaim(ctx dex.Context, _ dex.None) (*dex.RPCResult[View], error) {
	v, err := ViewAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[View]{Output: v}, nil
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Records the claim and approves it automatically when it is 500 USD or less."
type submitClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (submitClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	v := View{Claim: c}
	if c.AmountUSD <= AutoApprovalLimitUSD {
		v.Status, v.AutoApproved = StatusApproved, true
		if err := GateAttr.Set(ctx, gateNone); err != nil {
			return nil, err
		}
		if err := ViewAttr.Set(ctx, v); err != nil {
			return nil, err
		}
		return dex.GoTo(payClaim{}, c), nil
	}
	v.Status, v.PendingDecider, v.PendingRole = StatusPendingManager, c.Manager, RoleManager
	if err := GateAttr.Set(ctx, gateManager); err != nil {
		return nil, err
	}
	if err := ViewAttr.Set(ctx, v); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManagerDecision{}, c), nil
}

// recordDecision stores the decision on the claim view.
func recordDecision(ctx dex.Context, d Decision) error {
	v, err := ViewAttr.Get(ctx)
	if err != nil {
		return err
	}
	v.Decisions = append(v.Decisions, d)
	v.PendingDecider, v.PendingRole = "", ""
	if d.Approve {
		v.Status = StatusApproved
	} else {
		v.Status = StatusRejected
	}
	return ViewAttr.Set(ctx, v)
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits up to the manager deadline for the manager's decision, then escalates to the finance director."
type awaitManagerDecision struct{ dex.StepDefaults }

func (awaitManagerDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(GateAttr)}}
}

func (awaitManagerDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(ManagerDecisions.ForOne(), dex.Timer(ManagerDeadline())), nil
}

func (awaitManagerDecision) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	if ctx.HasTimerFired() {
		gate, err := GateAttr.Get(ctx)
		if err != nil {
			return nil, err
		}
		if gate == gateManagerDecided {
			// A decision was admitted just before the deadline; take it.
			return dex.GoTo(awaitManagerDecision{}, c), nil
		}
		if err := GateAttr.Set(ctx, gateDirector); err != nil {
			return nil, err
		}
		v, err := ViewAttr.Get(ctx)
		if err != nil {
			return nil, err
		}
		v.Status, v.PendingDecider, v.PendingRole = StatusPendingDirector, "finance director", RoleFinanceDirector
		if err := ViewAttr.Set(ctx, v); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitDirectorDecision{}, c), nil
	}
	msgs, err := ManagerDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if err := recordDecision(ctx, msgs[0]); err != nil {
		return nil, err
	}
	if msgs[0].Approve {
		return dex.GoTo(payClaim{}, c), nil
	}
	return dex.GracefulComplete(StatusRejected), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits without a deadline for the finance director's decision."
type awaitDirectorDecision struct{ dex.StepDefaults }

func (awaitDirectorDecision) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(DirectorDecisions.ForOne()), nil
}

func (awaitDirectorDecision) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	msgs, err := DirectorDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if err := recordDecision(ctx, msgs[0]); err != nil {
		return nil, err
	}
	if msgs[0].Approve {
		return dex.GoTo(payClaim{}, c), nil
	}
	return dex.GracefulComplete(StatusRejected), nil
}

func payOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: 2 * time.Second, BackoffCoefficient: 2,
			MaximumInterval: 5 * time.Minute, TotalDuration: 24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(waitForPayroll{}, nil),
	}
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Pays the approved claim through the payroll service using a reference derived from the claim number, so it is paid once."
type payClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll *PayrollClient
}

func (payClaim) GetStepOptions() *dex.StepOptions { return payOptions() }

func (s payClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	// The reference is stable across retries, time travel and overlapping attempts.
	number, err := s.payroll.Pay(ctx, "expense-claim-"+c.ClaimNumber, c)
	if err != nil {
		return nil, err
	}
	v, err := ViewAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	v.Status, v.PaymentNumber = StatusPaid, number
	if err := ViewAttr.Set(ctx, v); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(number), nil
}

// dex:group group-id:reimbursement group-label:"Reimbursement"
// dex:explanation text:"Pauses after payroll stayed unavailable beyond the retry budget, then tries paying again."
type waitForPayroll struct{ dex.StepDefaults }

func (waitForPayroll) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(dex.Timer(15 * time.Minute)), nil
}

func (waitForPayroll) Execute(_ dex.Context, c Claim) (*dex.StepDecision, error) {
	return dex.GoTo(payClaim{}, c), nil
}

func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim-view value-type:json editable:false description:"Current state of the claim"
func (*ExpenseClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	v, err := ViewAttr.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"claim-view": nil}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"claim-view": v}}, nil
}
