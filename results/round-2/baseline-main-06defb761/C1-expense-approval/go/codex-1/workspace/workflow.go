package expenseclaims

import (
	"context"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Claim struct {
	Number          string `json:"number"`
	Employee        string `json:"employee"`
	Manager         string `json:"manager"`
	FinanceDirector string `json:"financeDirector"`
	AmountCents     int64  `json:"amountCents"`
	Description     string `json:"description"`
}
type Decision struct {
	Actor    string  `json:"actor"`
	Source   string  `json:"source"`
	Approved bool    `json:"approved"`
	Comment  *string `json:"comment,omitempty"`
}
type State struct {
	Claim         Claim     `json:"claim"`
	Status        string    `json:"status"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"paymentNumber,omitempty"`
}
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var ClaimState = dex.DefineAttribute[State]("claim-state")
var hold = dex.DefineChannel[string]("hold")

type Payroll interface {
	Pay(context.Context, string, string, int64) (string, error)
}

// FixedPayroll stands in for a payroll service that deduplicates the supplied reference.
type FixedPayroll struct{}

func (FixedPayroll) Pay(_ context.Context, reference, _ string, _ int64) (string, error) {
	return "payment-" + reference, nil
}

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	Payroll Payroll
}

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(recordClaim{}), dex.DefineStep(awaitManager{}), dex.DefineStep(awaitDirector{}), dex.DefineStep(reimburse{Payroll: f.Payroll}), dex.DefineStep(retryPayment{}), dex.DefineStep(finishRejected{})}
}
func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ClaimState}, Channels: []dex.ChannelDef{hold}}
}
func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.SubmitDecision, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*ExpenseClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record the claim and route it for approval."
type recordClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (recordClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s := State{Claim: c, Status: "awaiting_manager"}
	if c.AmountCents <= 50000 {
		s.Status = "approved"
	}
	if err := ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	if s.Status == "approved" {
		return dex.GoTo(reimburse{}, c), nil
	}
	return dex.GoTo(awaitManager{}, c), nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Escalate an undecided claim after three days."
type awaitManager struct{ dex.StepDefaults }

func (awaitManager) WaitFor(ctx dex.Context, _ Claim) (*dex.Wait, error) {
	d := time.Until(ctx.FlowStartedAt().Add(72 * time.Hour))
	if d < 0 {
		d = 0
	}
	return dex.Until(dex.Timer(d)), nil
}
func (awaitManager) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}
}
func (awaitManager) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	if !ctx.HasTimerFired() {
		return dex.ForceFail("manager timer did not fire"), nil
	}
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if s.Status != "awaiting_manager" {
		return dex.DeadEnd(), nil
	}
	s.Status = "awaiting_finance_director"
	if err = ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitDirector{}, c), nil
}

// dex:group group-id:director group-label:"Director review"
// dex:explanation text:"Wait for the finance director without a deadline."
type awaitDirector struct{ dex.StepDefaults }

func (awaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(hold.ForOne()), nil
}
func (awaitDirector) Execute(_ dex.Context, _ Claim) (*dex.StepDecision, error) {
	return dex.DeadEnd(), nil
}

// dex:input field-name:actor value-type:string source:user required:true description:"Actor identifier"
// dex:input field-name:source value-type:string source:user required:true description:"Decision role"
// dex:input field-name:approved value-type:boolean source:user required:true description:"Approve the claim"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	valid := (s.Status == "awaiting_manager" && d.Source == "manager" && d.Actor == s.Claim.Manager && time.Now().Before(ctx.FlowStartedAt().Add(72*time.Hour))) || (s.Status == "awaiting_finance_director" && d.Source == "finance_director" && d.Actor == s.Claim.FinanceDirector)
	if !valid {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "decision not accepted: claim is no longer assigned to this actor"}}, nil
	}
	s.Decision = &d
	if d.Approved {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if err = ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}
	if d.Approved {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(reimburse{}, s.Claim)}
	} else {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(finishRejected{}, s.Claim)}
	}
	return result.CancelSteps(awaitManager{}, awaitDirector{}), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pay the approved claim using a stable payroll reference."
type reimburse struct {
	dex.StepDefaultsNoWaitFor[Claim]
	Payroll Payroll
}

func (reimburse) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: time.Minute, TotalDuration: 4 * time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(retryPayment{}, nil)}
}
func (p reimburse) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	n, err := p.Payroll.Pay(ctx, ctx.FlowID(), c.Employee, c.AmountCents)
	if err != nil {
		return nil, err
	}
	if n == "" {
		return nil, fmt.Errorf("payroll returned an empty payment number")
	}
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Status = "paid"
	s.PaymentNumber = n
	if err = ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(n), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Continue safe payroll retries after a retry budget is exhausted."
type retryPayment struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (retryPayment) Execute(ctx dex.Context, _ Claim) (*dex.StepDecision, error) {
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(reimburse{}, s.Claim), nil
}

// dex:group group-id:rejection group-label:"Rejection"
// dex:explanation text:"Finish a rejected claim."
type finishRejected struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (finishRejected) Execute(_ dex.Context, _ Claim) (*dex.StepDecision, error) {
	return dex.GracefulComplete("rejected"), nil
}
