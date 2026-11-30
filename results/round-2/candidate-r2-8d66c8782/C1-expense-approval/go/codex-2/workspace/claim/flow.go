package claim

import (
	"context"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Amounts are integer cents to avoid floating-point rounding.
type Claim struct {
	Number      string `json:"number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}
type Decision struct {
	Actor    string `json:"actor"`
	Role     string `json:"role"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}
type State struct {
	Claim         Claim     `json:"claim"`
	Status        string    `json:"status"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"paymentNumber,omitempty"`
}
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason"`
}

var ClaimState = dex.DefineAttribute[State]("claim-state")
var ManagerSignal = dex.DefineChannel[bool]("manager-signal")
var DirectorSignal = dex.DefineChannel[bool]("director-signal")

// Payroll must deduplicate by reference even when a call times out after paying.
type Payroll interface {
	Pay(context.Context, string, Claim) (string, error)
}
type ExpenseClaimFlow struct {
	dex.FlowDefaults
	Payroll Payroll
}

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(initialize{}), dex.DefineStep(awaitManager{}), dex.DefineStep(awaitDirector{}), dex.DefineStep(pay{payroll: f.Payroll}), dex.DefineStep(retryPayment{})}
}
func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ClaimState}, Channels: []dex.ChannelDef{ManagerSignal, DirectorSignal}}
}
func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.SubmitDecision, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}), dex.DefineRPC(f.GetClaim, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*ExpenseClaimFlow) GetClaim(ctx dex.Context, _ dex.None) (*dex.RPCResult[State], error) {
	s, e := ClaimState.Get(ctx)
	return &dex.RPCResult[State]{Output: s}, e
}
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*ExpenseClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// The controller is a demonstration trusted boundary. Production must authenticate Actor.
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	s, e := ClaimState.Get(ctx)
	if e != nil {
		return nil, e
	}
	expected := ""
	actor := ""
	if s.Status == "awaiting_manager" {
		expected = "manager"
		actor = s.Claim.Manager
	}
	if s.Status == "awaiting_finance_director" {
		expected = "finance_director"
		actor = FinanceDirector()
	}
	if expected == "" || d.Role != expected || d.Actor != actor {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "decision not accepted: claim is no longer awaiting this actor"}}, nil
	}
	s.Decision = &d
	if d.Approved {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if e = ClaimState.Set(ctx, s); e != nil {
		return nil, e
	}
	signal := ManagerSignal
	if d.Role == "finance_director" {
		signal = DirectorSignal
	}
	if e = signal.Publish(ctx, true); e != nil {
		return nil, e
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}
func FinanceDirector() string { return "finance-director" }

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
type initialize struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (initialize) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	if c.Number == "" || c.Employee == "" || c.Manager == "" || c.AmountCents <= 0 || c.Description == "" {
		return dex.ForceFail("invalid claim"), nil
	}
	s := State{Claim: c}
	if c.AmountCents <= 50000 {
		s.Status = "approved"
		if e := ClaimState.Set(ctx, s); e != nil {
			return nil, e
		}
		return dex.GoTo(pay{}, c), nil
	}
	s.Status = "awaiting_manager"
	if e := ClaimState.Set(ctx, s); e != nil {
		return nil, e
	}
	return dex.GoTo(awaitManager{}, c), nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Wait for a manager decision or escalate after three days."
type awaitManager struct{ dex.StepDefaults }

func (awaitManager) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}
}
func (awaitManager) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(ManagerSignal.ForOne(), dex.Timer(72*time.Hour)), nil
}
func (awaitManager) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, e := ClaimState.Get(ctx)
	if e != nil {
		return nil, e
	}
	if s.Status == "approved" {
		return dex.GoTo(pay{}, c), nil
	}
	if s.Status == "rejected" {
		return dex.GracefulComplete("rejected"), nil
	}
	if ctx.HasTimerFired() {
		s.Status = "awaiting_finance_director"
		if e = ClaimState.Set(ctx, s); e != nil {
			return nil, e
		}
		return dex.GoTo(awaitDirector{}, c), nil
	}
	return dex.ForceFail("unexpected manager wait result"), nil
}

// dex:group group-id:director group-label:"Director review"
// dex:explanation text:"Wait without a deadline for the finance director decision."
type awaitDirector struct{ dex.StepDefaults }

func (awaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(DirectorSignal.ForOne()), nil
}
func (awaitDirector) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, e := ClaimState.Get(ctx)
	if e != nil {
		return nil, e
	}
	if s.Status == "approved" {
		return dex.GoTo(pay{}, c), nil
	}
	if s.Status == "rejected" {
		return dex.GracefulComplete("rejected"), nil
	}
	return dex.ForceFail("unexpected director wait result"), nil
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Pay the approved claim using a stable payroll reference."
type pay struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll Payroll
}

func (pay) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: time.Minute, TotalDuration: 4 * time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(retryPayment{}, nil)}
}
func (p pay) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	call, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	number, e := p.payroll.Pay(call, "expense/"+ctx.FlowID(), c)
	if e != nil {
		return nil, e
	}
	if number == "" {
		return nil, fmt.Errorf("payroll returned an empty payment number")
	}
	s, e := ClaimState.Get(ctx)
	if e != nil {
		return nil, e
	}
	s.Status = "paid"
	s.PaymentNumber = number
	if e = ClaimState.Set(ctx, s); e != nil {
		return nil, e
	}
	return dex.GracefulComplete("paid"), nil
}

// dex:group group-id:payment group-label:"Reimbursement"
// dex:explanation text:"Continue reimbursement after an exhausted retry window."
type retryPayment struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (retryPayment) Execute(_ dex.Context, c Claim) (*dex.StepDecision, error) {
	return dex.GoTo(pay{}, c), nil
}
