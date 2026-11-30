package main

import (
	"context"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const director = "finance-director"

var ClaimState = dex.DefineAttribute[Claim]("claim")

type Claim struct {
	Number         string    `json:"number"`
	Employee       string    `json:"employee"`
	Manager        string    `json:"manager"`
	AmountCents    int64     `json:"amountCents"`
	Description    string    `json:"description"`
	Status         string    `json:"status"`
	Deadline       time.Time `json:"deadline"`
	DecisionSource string    `json:"decisionSource,omitempty"`
	Comment        string    `json:"comment,omitempty"`
	PaymentNumber  string    `json:"paymentNumber,omitempty"`
}
type ClaimInput struct {
	Number      string `json:"number"`
	Employee    string `json:"employee"`
	Manager     string `json:"manager"`
	AmountCents int64  `json:"amountCents"`
	Description string `json:"description"`
}
type Decision struct {
	Actor   string  `json:"actor"`
	Approve bool    `json:"approve"`
	Comment *string `json:"comment,omitempty"`
}
type DecisionResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason"`
}
type Payroll interface {
	Pay(context.Context, string, Claim) (string, error)
}
type fixedPayroll struct{}

func (fixedPayroll) Pay(_ context.Context, reference string, _ Claim) (string, error) {
	return "PAY-" + reference, nil
}

type ClaimFlow struct {
	dex.FlowDefaults
	payroll Payroll
}

func (f *ClaimFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(StartClaim{}), dex.DefineStep(EscalateClaim{}), dex.DefineStep(PayClaim{payroll: f.payroll}), dex.DefineStep(RetryPayment{})}
}
func (*ClaimFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{ClaimState}}
}
func (f *ClaimFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.DecideClaim, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}

// dex:group group-id:claim group-label:"Claim"
// dex:explanation text:"Records the claim and routes it for approval or payment."
type StartClaim struct {
	dex.StepDefaultsNoWaitFor[ClaimInput]
}

func (StartClaim) Execute(ctx dex.Context, input ClaimInput) (*dex.StepDecision, error) {
	c := Claim{Number: input.Number, Employee: input.Employee, Manager: input.Manager, AmountCents: input.AmountCents, Description: input.Description, Deadline: ctx.FlowStartedAt().Add(72 * time.Hour)}
	if c.AmountCents <= 50000 {
		c.Status = "approved"
		c.DecisionSource = "automatic"
	} else {
		c.Status = "manager"
	}
	if err := ClaimState.Set(ctx, c); err != nil {
		return nil, err
	}
	if c.Status == "approved" {
		return dex.GoTo(PayClaim{}, nil), nil
	}
	return dex.GoTo(EscalateClaim{}, nil), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Escalates an undecided claim to the finance director."
type EscalateClaim struct{ dex.StepDefaults }

func (EscalateClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ClaimState)}}
}
func (EscalateClaim) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	d := time.Until(ctx.FlowStartedAt().Add(72 * time.Hour))
	if d < 0 {
		d = 0
	}
	return dex.Until(dex.Timer(d)), nil
}
func (EscalateClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	c, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if c.Status == "manager" {
		c.Status = "finance-director"
		if err = ClaimState.Set(ctx, c); err != nil {
			return nil, err
		}
	}
	return dex.DeadEnd(), nil
}

// dex:input field-name:actor value-type:string source:user required:true description:"Verified actor identity"
// dex:input field-name:approve value-type:boolean source:user required:true description:"Approve the claim"
// dex:input field-name:comment value-type:string source:user required:false description:"Optional comment"
func (*ClaimFlow) DecideClaim(ctx dex.Context, d Decision) (*dex.RPCResult[DecisionResult], error) {
	c, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if c.Status == "manager" && !time.Now().Before(c.Deadline) {
		c.Status = "finance-director"
		if err = ClaimState.Set(ctx, c); err != nil {
			return nil, err
		}
	}
	source := ""
	if c.Status == "manager" && d.Actor == c.Manager {
		source = "manager"
	}
	if c.Status == "finance-director" && d.Actor == director {
		source = "finance-director"
	}
	if source == "" {
		return &dex.RPCResult[DecisionResult]{Output: DecisionResult{Reason: "Decision not accepted: claim is not awaiting this actor"}}, nil
	}
	c.DecisionSource = source
	if d.Comment != nil {
		c.Comment = *d.Comment
	}
	if d.Approve {
		c.Status = "approved"
	} else {
		c.Status = "rejected"
	}
	if err = ClaimState.Set(ctx, c); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[DecisionResult]{Output: DecisionResult{Accepted: true, Reason: "Decision accepted"}}
	if d.Approve {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(PayClaim{}, nil)}
	}
	return result.CancelSteps(EscalateClaim{}), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Pays an approved claim using a stable payroll reference."
type PayClaim struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	payroll Payroll
}

func (PayClaim) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: time.Minute, TotalDuration: 24 * time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(RetryPayment{}, nil)}
}
func (p PayClaim) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	c, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	call, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	n, err := p.payroll.Pay(call, "expense-claim/"+c.Number, c)
	if err != nil {
		return nil, err
	}
	if n == "" {
		return nil, fmt.Errorf("payroll returned an empty payment number")
	}
	c.PaymentNumber = n
	c.Status = "paid"
	if err = ClaimState.Set(ctx, c); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}

// dex:group group-id:payment group-label:"Payment"
// dex:explanation text:"Reschedules payment after the retry budget is exhausted."
type RetryPayment struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (RetryPayment) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GoTo(PayClaim{}, nil), nil
}

func (*ClaimFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:claim value-type:json editable:false description:"Claim and current state"
func (*ClaimFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	c, err := ClaimState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"claim": c}}, nil
}
