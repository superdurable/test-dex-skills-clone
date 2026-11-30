package main

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type Adjustment struct {
	Department string `json:"department"`
	Amount     int64  `json:"amount"`
	FailOpen   bool   `json:"failOpen"`
	Obsolete   bool   `json:"obsolete"`
	FailSave   bool   `json:"failSave"`
}
type RoundInput struct {
	InitialBalance int64        `json:"initialBalance"`
	Adjustments    []Adjustment `json:"adjustments"`
}
type Outcome struct {
	Department string    `json:"department"`
	Status     string    `json:"status"`
	StartedAt  time.Time `json:"startedAt"`
	FinishedAt time.Time `json:"finishedAt"`
	Stage      string    `json:"stage,omitempty"`
}
type Job struct {
	Adjustment Adjustment `json:"adjustment"`
	StartedAt  time.Time  `json:"startedAt"`
	Draft      int64      `json:"draft"`
	Revised    int64      `json:"revised"`
	Stage      string     `json:"stage"`
}

var ready = dex.DefineChannel[Adjustment]("approved-adjustments")
var balance = dex.DefineAttribute[int64]("balance")
var report = dex.DefineAttribute[[]Outcome]("report")
var total = dex.DefineAttribute[int]("total")

type BudgetRoundFlow struct{ dex.FlowDefaults }

func (*BudgetRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(StartRound{}), dex.DefineStep(CheckApproval{}), dex.DefineStep(NextAdjustment{}), dex.DefineStep(OpenDraft{}), dex.DefineStep(ComputeRevision{}), dex.DefineStep(SaveRevision{}), dex.DefineStep(FailedAdjustment{})}
}
func (*BudgetRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{balance, report, total}, Channels: []dex.ChannelDef{ready}}
}
func (f *BudgetRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*BudgetRoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:balance value-type:int64 editable:false description:"Current saved balance"
// dex:field attribute-key:report value-type:array editable:false description:"Department outcomes"
func (*BudgetRoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	b, e := balance.Get(ctx)
	if e != nil {
		return nil, e
	}
	r, e := report.Get(ctx)
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"balance": b, "report": r}}, nil
}

// dex:group group-id:start group-label:"Start round"
// dex:explanation text:"Initialize the round and start approval checks concurrently."
type StartRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (StartRound) Execute(ctx dex.Context, in RoundInput) (*dex.StepDecision, error) {
	if err := balance.Set(ctx, in.InitialBalance); err != nil {
		return nil, err
	}
	if err := report.Set(ctx, []Outcome{}); err != nil {
		return nil, err
	}
	if err := total.Set(ctx, len(in.Adjustments)); err != nil {
		return nil, err
	}
	if len(in.Adjustments) == 0 {
		return dex.GracefulComplete(nil), nil
	}
	movements := []dex.StepMovement{dex.MovementOf(NextAdjustment{}, nil)}
	for _, a := range in.Adjustments {
		movements = append(movements, dex.MovementOf(CheckApproval{}, a))
	}
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:approve group-label:"Approve adjustments"
// dex:explanation text:"Check one department and enqueue its approved adjustment."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 6 * time.Hour, HeartbeatTimeout: 6 * time.Hour}
}
func (CheckApproval) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	if err := fakeApproval(ctx, a); err != nil {
		return nil, err
	}
	if err := ready.Publish(ctx, a); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:apply group-label:"Apply adjustments"
// dex:explanation text:"Take the next approved adjustment for exclusive application."
type NextAdjustment struct{ dex.StepDefaults }

func (NextAdjustment) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(ready.ForOne()), nil
}
func (NextAdjustment) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	a, e := ready.GetConditionResults(ctx)
	if e != nil {
		return nil, e
	}
	return dex.GoTo(OpenDraft{}, Job{Adjustment: a[0], StartedAt: time.Now().UTC(), Stage: "open"}), nil
}
func stageOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Minute, HeartbeatTimeout: 30 * time.Minute, ExecuteRetry: &dex.RetryPolicy{MaximumAttempts: 2, InitialInterval: time.Second, TotalDuration: time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(FailedAdjustment{}, nil)}
}

// dex:group group-id:apply group-label:"Apply adjustments"
// dex:explanation text:"Open the draft from the latest saved balance."
type OpenDraft struct{ dex.StepDefaultsNoWaitFor[Job] }

func (OpenDraft) GetStepOptions() *dex.StepOptions { return stageOptions() }
func (OpenDraft) Execute(ctx dex.Context, j Job) (*dex.StepDecision, error) {
	b, e := balance.Get(ctx)
	if e != nil {
		return nil, e
	}
	j.Draft, e = fakeOpen(ctx, j.Adjustment, b)
	if e != nil {
		return nil, e
	}
	j.Stage = "compute"
	return dex.GoTo(ComputeRevision{}, j), nil
}

// dex:group group-id:apply group-label:"Apply adjustments"
// dex:explanation text:"Compute revised figures or withdraw an obsolete adjustment."
type ComputeRevision struct{ dex.StepDefaultsNoWaitFor[Job] }

func (ComputeRevision) GetStepOptions() *dex.StepOptions { return stageOptions() }
func (ComputeRevision) Execute(ctx dex.Context, j Job) (*dex.StepDecision, error) {
	revised, obsolete, e := fakeCompute(ctx, j.Adjustment, j.Draft)
	if e != nil {
		return nil, e
	}
	if obsolete {
		done, err := finish(ctx, j, "withdrawn")
		if err != nil {
			return nil, err
		}
		if done {
			return dex.GracefulComplete(nil), nil
		}
		return dex.GoTo(NextAdjustment{}, nil), nil
	}
	j.Revised = revised
	j.Stage = "save"
	return dex.GoTo(SaveRevision{}, j), nil
}

// dex:group group-id:apply group-label:"Apply adjustments"
// dex:explanation text:"Save the already computed figures."
type SaveRevision struct{ dex.StepDefaultsNoWaitFor[Job] }

func (SaveRevision) GetStepOptions() *dex.StepOptions { return stageOptions() }
func (SaveRevision) Execute(ctx dex.Context, j Job) (*dex.StepDecision, error) {
	if e := fakeSave(ctx, j.Adjustment, j.Revised); e != nil {
		return nil, e
	}
	if e := balance.Set(ctx, j.Revised); e != nil {
		return nil, e
	}
	done, err := finish(ctx, j, "saved")
	if err != nil {
		return nil, err
	}
	if done {
		return dex.GracefulComplete(nil), nil
	}
	return dex.GoTo(NextAdjustment{}, nil), nil
}

// dex:group group-id:apply group-label:"Apply adjustments"
// dex:explanation text:"Record an adjustment whose stage exhausted its attempts."
type FailedAdjustment struct{ dex.StepDefaultsNoWaitFor[Job] }

func (FailedAdjustment) Execute(ctx dex.Context, j Job) (*dex.StepDecision, error) {
	done, err := finish(ctx, j, "failed")
	if err != nil {
		return nil, err
	}
	if done {
		return dex.GracefulComplete(nil), nil
	}
	return dex.GoTo(NextAdjustment{}, nil), nil
}
func finish(ctx dex.Context, j Job, status string) (bool, error) {
	r, e := report.Get(ctx)
	if e != nil {
		return false, e
	}
	o := Outcome{Department: j.Adjustment.Department, Status: status, StartedAt: j.StartedAt, FinishedAt: time.Now().UTC()}
	if status == "failed" {
		o.Stage = j.Stage
	}
	r = append(r, o)
	if e = report.Set(ctx, r); e != nil {
		return false, e
	}
	n, e := total.Get(ctx)
	if e != nil {
		return false, e
	}
	return len(r) == n, nil
}

// Fake services are pure fixed-result functions; their arguments stand in for a
// durable idempotency key and provider state in a real integration.
func fakeApproval(ctx dex.Context, a Adjustment) error { return ctx.Err() }
func fakeOpen(ctx dex.Context, a Adjustment, b int64) (int64, error) {
	if e := ctx.Err(); e != nil {
		return 0, e
	}
	if a.FailOpen {
		return 0, errors.New("simulated open failure")
	}
	return b, nil
}
func fakeCompute(ctx dex.Context, a Adjustment, b int64) (int64, bool, error) {
	if e := ctx.Err(); e != nil {
		return 0, false, e
	}
	return b + a.Amount, a.Obsolete, nil
}
func fakeSave(ctx dex.Context, a Adjustment, b int64) error {
	if e := ctx.Err(); e != nil {
		return e
	}
	if a.FailSave {
		return fmt.Errorf("simulated save failure")
	}
	return nil
}
