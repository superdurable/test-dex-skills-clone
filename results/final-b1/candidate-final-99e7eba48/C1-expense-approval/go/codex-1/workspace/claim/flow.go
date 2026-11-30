package claim

import (
	"context"
	"github.com/superdurable/dex/sdk-go/dex"
	"time"
)

type Claim struct {
	Number      string `json:"number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amount_cents"`
	Description string `json:"description"`
}
type Decision struct {
	Actor   string `json:"actor"`
	Role    string `json:"role"`
	Approve bool   `json:"approve"`
	Comment string `json:"comment,omitempty"`
}
type State struct {
	Claim         Claim     `json:"claim"`
	Status        string    `json:"status"`
	Decider       string    `json:"decider,omitempty"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"payment_number,omitempty"`
}
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var StateAttribute = dex.DefineAttribute[State]("claim-state")
var managerSignal = dex.DefineChannel[bool]("manager-decision")
var directorSignal = dex.DefineChannel[bool]("director-decision")

type Payroll interface {
	Pay(context.Context, Claim, string) (string, error)
}
type Flow struct {
	dex.FlowDefaults
	Payroll  Payroll
	Director string
}

func (f *Flow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(AssessClaim{}), dex.DefineStep(AwaitManager{Director: f.Director}), dex.DefineStep(AwaitDirector{}), dex.DefineStep(ReimburseClaim{Payroll: f.Payroll})}
}
func (f *Flow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{StateAttribute}, Channels: []dex.ChannelDef{managerSignal, directorSignal}}
}
func (f *Flow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.DecideClaim, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(StateAttribute)}}), dex.DefineRPC(f.GetClaim, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (f *Flow) GetClaim(ctx dex.Context, _ dex.None) (*dex.RPCResult[State], error) {
	s, e := StateAttribute.Get(ctx)
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[State]{Output: s}, nil
}
func (*Flow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*Flow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (f *Flow) DecideClaim(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	s, e := StateAttribute.Get(ctx)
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
		actor = f.Director
	}
	if expected == "" || d.Role != expected || d.Actor != actor {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "decision not accepted: claim is no longer awaiting this actor"}}, nil
	}
	s.Decision = &d
	s.Decider = ""
	if d.Approve {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if e = StateAttribute.Set(ctx, s); e != nil {
		return nil, e
	}
	if expected == "manager" {
		e = managerSignal.Publish(ctx, true)
	} else {
		e = directorSignal.Publish(ctx, true)
	}
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Assess the claim against the automatic approval threshold."
type AssessClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (AssessClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s := State{Claim: c}
	if c.AmountCents <= 50000 {
		s.Status = "approved"
	} else {
		s.Status = "awaiting_manager"
		s.Decider = c.Manager
	}
	if e := StateAttribute.Set(ctx, s); e != nil {
		return nil, e
	}
	if s.Status == "approved" {
		return dex.GoTo(ReimburseClaim{}, c), nil
	}
	return dex.GoTo(AwaitManager{}, c), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the manager or escalate after three days."
type AwaitManager struct {
	dex.StepDefaults
	Director string
}

func (AwaitManager) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(StateAttribute)}}
}
func (AwaitManager) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(managerSignal.ForOne(), dex.Timer(72*time.Hour)), nil
}
func (a AwaitManager) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, e := StateAttribute.Get(ctx)
	if e != nil {
		return nil, e
	}
	if s.Status == "approved" {
		return dex.GoTo(ReimburseClaim{}, c), nil
	}
	if s.Status == "rejected" {
		return dex.GracefulComplete("rejected"), nil
	}
	if ctx.HasTimerFired() {
		s.Status = "awaiting_finance_director"
		s.Decider = a.Director
		if e = StateAttribute.Set(ctx, s); e != nil {
			return nil, e
		}
		return dex.GoTo(AwaitDirector{}, c), nil
	}
	return dex.ForceFail("unexpected manager wait result"), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Wait for the finance director's decision."
type AwaitDirector struct{ dex.StepDefaults }

func (AwaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(directorSignal.ForOne()), nil
}
func (AwaitDirector) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, e := StateAttribute.Get(ctx)
	if e != nil {
		return nil, e
	}
	if s.Status == "approved" {
		return dex.GoTo(ReimburseClaim{}, c), nil
	}
	return dex.GracefulComplete("rejected"), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse an approved claim using its stable payroll reference."
type ReimburseClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
	Payroll Payroll
}

func (ReimburseClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 24 * time.Hour, HeartbeatTimeout: time.Minute, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 1000, TotalDuration: 365 * 24 * time.Hour}}
}
func (p ReimburseClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	for {
		call, cancel := context.WithTimeout(ctx, 10*time.Second)
		number, e := p.Payroll.Pay(call, c, "expense/"+ctx.FlowID())
		cancel()
		if e == nil {
			s, e := StateAttribute.Get(ctx)
			if e != nil {
				return nil, e
			}
			s.Status = "paid"
			s.PaymentNumber = number
			if e = StateAttribute.Set(ctx, s); e != nil {
				return nil, e
			}
			return dex.GracefulComplete("paid"), nil
		}
		if e = ctx.RecordHeartbeat(nil); e != nil {
			return nil, e
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(30 * time.Second):
		}
	}
}
