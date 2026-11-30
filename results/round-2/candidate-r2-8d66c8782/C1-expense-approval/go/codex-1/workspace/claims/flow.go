package claims

import (
	"context"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Claim struct {
	Number      string `json:"number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	Director    string `json:"director"`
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
	Decider       string    `json:"decider,omitempty"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"paymentNumber,omitempty"`
}
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var ClaimState = dex.DefineAttribute[State]("claim-state")
var ManagerDecisionReady = dex.DefineChannel[bool]("manager-decision-ready")
var DirectorDecisionReady = dex.DefineChannel[bool]("director-decision-ready")

type Payroll interface {
	Pay(context.Context, string, Claim) (string, error)
}

// FixedPayroll stands in for a payroll provider that honors the reference.
type FixedPayroll struct{}

func (FixedPayroll) Pay(_ context.Context, reference string, _ Claim) (string, error) {
	return "PAY-" + reference, nil
}

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	Payroll Payroll
}

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(initialize{}), dex.DefineStep(awaitManager{}), dex.DefineStep(awaitDirector{}), dex.DefineStep(reimburse{payroll: f.Payroll}), dex.DefineStep(resumePayment{})}
}
func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ClaimState}, Channels: []dex.ChannelDef{ManagerDecisionReady, DirectorDecisionReady}}
}
func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil), dex.DefineRPC(f.SubmitDecision, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}})}
}

// SubmitDecision serializes eligibility and the decision with escalation.
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if (s.Status != "awaiting_manager" && s.Status != "awaiting_director") || d.Actor != s.Decider || (s.Status == "awaiting_manager" && d.Role != "manager") || (s.Status == "awaiting_director" && d.Role != "finance_director") {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "decision not accepted: claim is not awaiting this actor and role"}}, nil
	}
	s.Decision = &d
	s.Decider = ""
	if d.Approved {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if err := ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	signal := ManagerDecisionReady
	if d.Role == "finance_director" {
		signal = DirectorDecisionReady
	}
	if err := signal.Publish(ctx, true); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true}}, nil
}

// dex:group group-id:submission group-label:"Submission"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
type initialize struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (initialize) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	if c.Number == "" || c.Employee == "" || c.Manager == "" || c.Director == "" || c.AmountCents <= 0 || c.Description == "" {
		return dex.ForceFail("invalid claim"), nil
	}
	s := State{Claim: c}
	if c.AmountCents <= 50000 {
		s.Status = "approved"
		if err := ClaimState.Set(ctx, s); err != nil {
			return nil, err
		}
		return dex.GoTo(reimburse{}, c), nil
	}
	s.Status = "awaiting_manager"
	s.Decider = c.Manager
	if err := ClaimState.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitManager{}, c), nil
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait three days for the manager and escalate if necessary."
type awaitManager struct{ dex.StepDefaults }

func (awaitManager) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(ManagerDecisionReady.ForOne(), dex.Timer(72*time.Hour)), nil
}
func (awaitManager) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}
}
func (awaitManager) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if s.Status == "approved" {
		return dex.GoTo(reimburse{}, c), nil
	}
	if s.Status == "rejected" {
		return dex.GracefulComplete("rejected"), nil
	}
	if ctx.HasTimerFired() {
		s.Status = "awaiting_director"
		s.Decider = c.Director
		if err := ClaimState.Set(ctx, s); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitDirector{}, c), nil
	}
	return nil, fmt.Errorf("decision signal without decision")
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Wait without a deadline for the finance director."
type awaitDirector struct{ dex.StepDefaults }

func (awaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(DirectorDecisionReady.ForOne()), nil
}
func (awaitDirector) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if s.Status == "approved" {
		return dex.GoTo(reimburse{}, c), nil
	}
	if s.Status == "rejected" {
		return dex.GracefulComplete("rejected"), nil
	}
	return nil, fmt.Errorf("decision signal without decision")
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reimburse using a stable payroll reference until payment succeeds."
type reimburse struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll Payroll
}

func (reimburse) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 24 * time.Hour, HeartbeatTimeout: time.Minute, ExecuteFailure: dex.ProceedToOnExecuteFailure(resumePayment{}, nil)}
}
func (s reimburse) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	for {
		call, cancel := context.WithTimeout(ctx, 10*time.Second)
		number, err := s.payroll.Pay(call, ctx.FlowID(), c)
		cancel()
		if err == nil {
			state, e := ClaimState.Get(ctx)
			if e != nil {
				return nil, e
			}
			state.Status = "paid"
			state.PaymentNumber = number
			if e = ClaimState.Set(ctx, state); e != nil {
				return nil, e
			}
			return dex.GracefulComplete("paid"), nil
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if e := ctx.RecordHeartbeat(nil); e != nil {
			return nil, e
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(20 * time.Second):
		}
	}
}

// GetDexSummary provides a minimal Dex Web summary.
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay leaves detailed state to the controller.
func (*ExpenseClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Resume payment after an exhausted execution attempt."
type resumePayment struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (resumePayment) Execute(_ dex.Context, c Claim) (*dex.StepDecision, error) {
	return dex.GoTo(reimburse{}, c), nil
}
