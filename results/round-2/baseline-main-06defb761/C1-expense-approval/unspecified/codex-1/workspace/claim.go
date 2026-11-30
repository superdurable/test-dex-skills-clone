package main

import (
	"context"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Claim struct {
	Number      string `json:"number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amount_cents"`
	Description string `json:"description"`
}
type Decision struct {
	Actor   string  `json:"actor"`
	Role    string  `json:"role"`
	Approve bool    `json:"approve"`
	Comment *string `json:"comment,omitempty"`
}
type ClaimState struct {
	Claim         Claim     `json:"claim"`
	Status        string    `json:"status"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"payment_number,omitempty"`
}

var Hold = dex.DefineChannel[string]("hold")
var State = dex.DefineAttribute[ClaimState]("claim-state")

type Payroll interface {
	Pay(context.Context, string, Claim) (string, error)
}
type FixedPayroll struct{}

func (FixedPayroll) Pay(_ context.Context, reference string, _ Claim) (string, error) {
	return "PAY-" + reference, nil
}

type ClaimFlow struct {
	dex.FlowDefaults
	Payroll Payroll
}

func (f *ClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(BeginClaim{}), dex.DefineStep(EscalateClaim{}), dex.DefineStep(PayClaim{Payroll: f.Payroll}), dex.DefineStep(CloseClaim{}), dex.DefineStep(RetryPayment{}), dex.DefineStep(AwaitDirector{})}
}
func (*ClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{State}, Channels: []dex.ChannelDef{Hold}}
}
func (f *ClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.DecideClaim, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*ClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*ClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:start group-label:"Submit"
// dex:explanation text:"Route the submitted claim for approval or payment."
type BeginClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (BeginClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}
func (BeginClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	s, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	if s.Status != "awaiting_manager" && s.Status != "approved" {
		return dex.DeadEnd(), nil
	}
	if claim.AmountCents > 50000 && s.Status == "approved" {
		return dex.DeadEnd(), nil
	}
	if claim.AmountCents <= 50000 {
		return dex.GoTo(PayClaim{}, claim), nil
	}
	return dex.GoTo(EscalateClaim{}, claim), nil
}

// dex:group group-id:review group-label:"Review"
// dex:explanation text:"Escalate an undecided claim to the finance director after three days."
type EscalateClaim struct{ dex.StepDefaults }

func (EscalateClaim) WaitFor(ctx dex.Context, _ Claim) (*dex.Wait, error) {
	remaining := time.Until(ctx.FlowStartedAt().Add(72 * time.Hour))
	if remaining < 0 {
		remaining = 0
	}
	return dex.Until(dex.Timer(remaining)), nil
}
func (EscalateClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}
func (EscalateClaim) Execute(ctx dex.Context, _ Claim) (*dex.StepDecision, error) {
	s, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	if s.Status == "awaiting_manager" {
		s.Status = "awaiting_finance_director"
		if err = State.Set(ctx, s); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(AwaitDirector{}, s.Claim), nil
}

type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

func (*ClaimFlow) DecideClaim(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	s, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	eligible := (s.Status == "awaiting_manager" && d.Role == "manager" && d.Actor == s.Claim.Manager) || (s.Status == "awaiting_finance_director" && d.Role == "finance_director" && d.Actor == "finance-director")
	if !eligible {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "decision not accepted: claim is no longer assigned to this actor"}}, nil
	}
	s.Decision = &d
	if d.Approve {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if err = State.Set(ctx, s); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}
	if d.Approve {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(PayClaim{}, s.Claim)}
	} else {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(CloseClaim{}, s.Claim)}
	}
	return result.CancelSteps(EscalateClaim{}, AwaitDirector{}), nil
}

// dex:group group-id:payment group-label:"Reimburse"
// dex:explanation text:"Reimburse an approved claim using its stable payroll reference."
type PayClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	Payroll Payroll
}

func (PayClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second, HeartbeatTimeout: 30 * time.Second, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: time.Minute, TotalDuration: 365 * 24 * time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(RetryPayment{}, nil)}
}
func (p PayClaim) Execute(ctx dex.Context, claim Claim) (*dex.StepDecision, error) {
	call, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	number, err := p.Payroll.Pay(call, ctx.FlowID(), claim)
	if err != nil {
		return nil, err
	}
	s, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Status = "paid"
	s.PaymentNumber = number
	if err = State.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(number), nil
}

// dex:group group-id:payment group-label:"Reimburse"
// dex:explanation text:"Resume payment retries after the retry budget is exhausted."
type RetryPayment struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (RetryPayment) Execute(_ dex.Context, c Claim) (*dex.StepDecision, error) {
	return dex.GoTo(PayClaim{}, c), nil
}

// dex:group group-id:close group-label:"Close"
// dex:explanation text:"Close a rejected claim."
type CloseClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (CloseClaim) Execute(_ dex.Context, _ Claim) (*dex.StepDecision, error) {
	return dex.GracefulComplete("rejected"), nil
}

// dex:group group-id:director group-label:"Director review"
// dex:explanation text:"Wait without a deadline for the finance director's decision."
type AwaitDirector struct{ dex.StepDefaults }

func (AwaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(Hold.ForOne()), nil
}
func (AwaitDirector) Execute(_ dex.Context, _ Claim) (*dex.StepDecision, error) {
	return dex.DeadEnd(), nil
}
