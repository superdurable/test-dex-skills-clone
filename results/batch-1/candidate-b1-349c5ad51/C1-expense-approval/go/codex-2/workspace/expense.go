package main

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
	ID       string `json:"id"`
	Actor    string `json:"actor"`
	Source   string `json:"source"`
	Approved bool   `json:"approved"`
	Comment  string `json:"comment,omitempty"`
}
type ClaimState struct {
	Claim         Claim     `json:"claim"`
	Status        string    `json:"status"`
	Decision      *Decision `json:"decision,omitempty"`
	PaymentNumber string    `json:"paymentNumber,omitempty"`
}

var state = dex.DefineAttribute[ClaimState]("claim-state")
var stage = dex.DefineAttribute[string]("stage")
var managerDecisions = dex.DefineChannel[Decision]("manager-decisions")
var directorDecisions = dex.DefineChannel[Decision]("director-decisions")

type Payroll interface {
	Pay(context.Context, string, Claim) (string, error)
}
type FixedPayroll struct{}

func (FixedPayroll) Pay(_ context.Context, _ string, _ Claim) (string, error) {
	return "PAY-EXAMPLE-001", nil
}

type ExpenseClaimFlow struct {
	dex.FlowDefaults
	payroll Payroll
}

func (f *ExpenseClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(recordClaim{}), dex.DefineStep(awaitManager{}), dex.DefineStep(awaitDirector{}), dex.DefineStep(reimburse{payroll: f.payroll})}
}
func (*ExpenseClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{state, stage}, Channels: []dex.ChannelDef{managerDecisions, directorDecisions}}
}
func (f *ExpenseClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.SubmitDecision, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func save(ctx dex.Context, s ClaimState) error {
	if err := state.Set(ctx, s); err != nil {
		return err
	}
	return stage.Set(ctx, s.Status)
}

// dex:group group-id:record group-label:"Record claim"
// dex:explanation text:"Record the claim and apply the automatic approval threshold."
type recordClaim struct {
	dex.StepDefaultsNoWaitFor[Claim]
}

func (recordClaim) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	if c.Number == "" || c.Employee == "" || c.Manager == "" || c.FinanceDirector == "" || c.AmountCents <= 0 || c.Description == "" {
		return dex.ForceFail("invalid claim"), nil
	}
	s := ClaimState{Claim: c, Status: "awaiting_manager"}
	if c.AmountCents <= 50000 {
		s.Status = "approved"
	}
	if err := save(ctx, s); err != nil {
		return nil, err
	}
	if s.Status == "approved" {
		return dex.GoTo(reimburse{}, c), nil
	}
	return dex.GoTo(awaitManager{}, c), nil
}

// dex:group group-id:manager group-label:"Manager decision"
// dex:explanation text:"Wait three days for a manager decision and escalate when the timer wins."
type awaitManager struct{ dex.StepDefaults }

func (awaitManager) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.AnyOf(managerDecisions.ForOne(), dex.Timer(72*time.Hour)), nil
}
func (awaitManager) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	if ctx.HasTimerFired() {
		s.Status = "awaiting_finance_director"
		if err := save(ctx, s); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitDirector{}, c), nil
	}
	ds, err := managerDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	d := ds[0]
	s.Decision = &d
	if d.Approved {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if err := save(ctx, s); err != nil {
		return nil, err
	}
	if d.Approved {
		return dex.GoTo(reimburse{}, c), nil
	}
	return dex.GracefulComplete(nil), nil
}

// dex:group group-id:director group-label:"Finance director decision"
// dex:explanation text:"Wait for the finance director to approve or reject the escalated claim."
type awaitDirector struct{ dex.StepDefaults }

func (awaitDirector) WaitFor(_ dex.Context, _ Claim) (*dex.Wait, error) {
	return dex.Until(directorDecisions.ForOne()), nil
}
func (awaitDirector) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	ds, err := directorDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	d := ds[0]
	s.Decision = &d
	if d.Approved {
		s.Status = "approved"
	} else {
		s.Status = "rejected"
	}
	if err := save(ctx, s); err != nil {
		return nil, err
	}
	if d.Approved {
		return dex.GoTo(reimburse{}, c), nil
	}
	return dex.GracefulComplete(nil), nil
}

// dex:group group-id:pay group-label:"Reimburse"
// dex:explanation text:"Reimburse the approved claim using its stable payroll reference."
type reimburse struct {
	dex.StepDefaultsNoWaitFor[Claim]
	payroll Payroll
}

func (reimburse) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 0, TotalDuration: 365 * 24 * time.Hour}}
}
func (p reimburse) Execute(ctx dex.Context, c Claim) (*dex.StepDecision, error) {
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	number, err := p.payroll.Pay(callCtx, "expense/"+c.Number, c)
	if err != nil {
		return nil, err
	}
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Status = "paid"
	s.PaymentNumber = number
	if err := save(ctx, s); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}
func (*ExpenseClaimFlow) SubmitDecision(ctx dex.Context, d Decision) (*dex.RPCResult[bool], error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	if d.ID == "" {
		return nil, fmt.Errorf("decision ID is required")
	}
	switch {
	case s.Status == "awaiting_manager" && d.Source == "manager" && d.Actor == s.Claim.Manager:
		err = managerDecisions.Publish(ctx, d)
	case s.Status == "awaiting_finance_director" && d.Source == "finance_director" && d.Actor == s.Claim.FinanceDirector:
		err = directorDecisions.Publish(ctx, d)
	default:
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}
func (*ExpenseClaimFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*ExpenseClaimFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
