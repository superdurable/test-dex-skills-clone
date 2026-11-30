package main

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// State is bounded by the agreement's maximum of 10,000 exports.
type State struct {
	Total     int            `json:"total"`
	Scheduled int            `json:"scheduled"`
	Done      int            `json:"done"`
	Exports   map[int]Export `json:"exports"`
}
type Export struct {
	Number int    `json:"number"`
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
	Amount int64  `json:"amount,omitempty"`
}
type StartInput struct {
	Count int `json:"count"`
}
type Work struct {
	Number int `json:"number"`
}
type Resolution struct {
	Number   int    `json:"number"`
	Decision string `json:"decision"`
}

var state = dex.DefineAttribute[State]("agreement-state")
var commands = dex.DefineChannel[string]("schedule-commands")
var decisions = dex.DefineChannelMap[string]("export-decisions")

type ParkingAgreement struct{ dex.FlowDefaults }

func (*ParkingAgreement) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(openAgreement{}), dex.DefineStep(waitSchedule{}), dex.DefineStep(bookExport{}), dex.DefineStep(recordBooked{}), dex.DefineStep(recordFailure{}), dex.DefineStep(awaitDecision{}), dex.DefineStep(recordSkipped{}), dex.DefineStep(finishSchedule{})}
}
func (*ParkingAgreement) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{state}, Channels: []dex.ChannelDef{commands, decisions}}
}
func (f *ParkingAgreement) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.ExportNow, nil), dex.DefineRPC(f.SkipNext, nil), dex.DefineRPC(f.ResolveExport, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(state)}}), dex.DefineRPC(f.GetState, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*ParkingAgreement) ExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := commands.Publish(ctx, "export"); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*ParkingAgreement) SkipNext(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := commands.Publish(ctx, "skip"); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*ParkingAgreement) ResolveExport(ctx dex.Context, in Resolution) (*dex.RPCResult[bool], error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	e, ok := s.Exports[in.Number]
	if !ok || e.Status != "failed" || (in.Decision != "retry" && in.Decision != "skip") {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	e.Status = "decision-pending"
	s.Exports[in.Number] = e
	if err = state.Set(ctx, s); err != nil {
		return nil, err
	}
	if err = decisions.Publish(ctx, fmt.Sprint(in.Number), in.Decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}
func (*ParkingAgreement) GetState(ctx dex.Context, _ dex.None) (*dex.RPCResult[State], error) {
	s, err := state.Get(ctx)
	return &dex.RPCResult[State]{Output: s}, err
}
func (*ParkingAgreement) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:agreement-state value-type:json editable:false description:"Agreement progress and exports"
func (*ParkingAgreement) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"agreement-state": s}}, nil
}
func lockState() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(state)}}
}

// dex:group group-id:agreement group-label:"Agreement"
// dex:explanation text:"Open the fixed-size agreement."
type openAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (openAgreement) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	if in.Count < 1 || in.Count > 10000 {
		return dex.ForceFail("count must be between 1 and 10000"), nil
	}
	if err := state.Set(ctx, State{Total: in.Count, Exports: map[int]Export{}}); err != nil {
		return nil, err
	}
	return dex.GoTo(waitSchedule{}, Work{Number: 1}), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next scheduled export or operator command."
type waitSchedule struct{ dex.StepDefaults }

func (waitSchedule) GetStepOptions() *dex.StepOptions { return lockState() }
func (waitSchedule) WaitFor(_ dex.Context, _ Work) (*dex.Wait, error) {
	return dex.AnyOf(commands.ForOne(), dex.Timer(6*time.Hour)), nil
}
func (waitSchedule) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	cmd, err := commands.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Scheduled++
	skip := len(cmd) > 0 && cmd[0] == "skip"
	status := "booking"
	if skip {
		status = "skipped"
		s.Done++
	}
	s.Exports[w.Number] = Export{Number: w.Number, Status: status}
	if err = state.Set(ctx, s); err != nil {
		return nil, err
	}
	if w.Number == s.Total {
		if skip {
			return dex.GracefulComplete(nil), nil
		}
		return dex.GoToMany(dex.MovementOf(bookExport{}, w), dex.MovementOf(finishSchedule{}, nil)), nil
	}
	if skip {
		return dex.GoTo(waitSchedule{}, Work{w.Number + 1}), nil
	}
	return dex.GoToMany(dex.MovementOf(waitSchedule{}, Work{w.Number + 1}), dex.MovementOf(bookExport{}, w)), nil
}

// fixedTakings represents a stable snapshot of the export's meter takings, in cents.
func fixedTakings(_ int) int64 { return 10000 }

// fixedLedger models a ledger that rejects export 2; a real ledger must deduplicate reference.
func fixedLedger(_ string, number int, _ int64) error {
	if number == 2 {
		return errors.New("treasury ledger unavailable (fixed example rejection)")
	}
	return nil
}

// dex:group group-id:booking group-label:"Book export"
// dex:explanation text:"Book an export using a stable ledger reference."
type bookExport struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (bookExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 2 * time.Hour, HeartbeatTimeout: 2 * time.Hour, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 3, TotalDuration: 7 * time.Hour}, ExecuteFailure: dex.ProceedToOnExecuteFailure(recordFailure{}, nil)}
}
func (bookExport) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	if err := fixedLedger(fmt.Sprintf("%s-export-%d", ctx.FlowID(), w.Number), w.Number, fixedTakings(w.Number)); err != nil {
		return nil, err
	}
	return dex.GoTo(recordBooked{}, w), nil
}

// dex:group group-id:booking group-label:"Book export"
// dex:explanation text:"Record a successful booking."
type recordBooked struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordBooked) GetStepOptions() *dex.StepOptions { return lockState() }
func (recordBooked) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	e := s.Exports[w.Number]
	e.Status = "booked"
	e.Reason = ""
	e.Amount = fixedTakings(w.Number)
	s.Exports[w.Number] = e
	s.Done++
	if err = state.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:booking group-label:"Book export"
// dex:explanation text:"Record the exhausted booking error for an operator."
type recordFailure struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordFailure) GetStepOptions() *dex.StepOptions { return lockState() }
func (recordFailure) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	e := s.Exports[w.Number]
	e.Status = "failed"
	e.Reason = "booking attempts exhausted"
	if x := ctx.RecoveryError(); x != nil {
		e.Reason = x.Detail
	}
	s.Exports[w.Number] = e
	if err = state.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitDecision{}, w), nil
}

// dex:group group-id:recovery group-label:"Resolve failure"
// dex:explanation text:"Wait for this export's retry or skip decision."
type awaitDecision struct{ dex.StepDefaults }

func (awaitDecision) WaitFor(_ dex.Context, w Work) (*dex.Wait, error) {
	return dex.Until(decisions.ForOne(fmt.Sprint(w.Number))), nil
}
func (awaitDecision) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	d, err := decisions.GetConditionResults(ctx, fmt.Sprint(w.Number))
	if err != nil {
		return nil, err
	}
	if d[0] == "skip" {
		return dex.GoTo(recordSkipped{}, w), nil
	}
	return dex.GoTo(bookExport{}, w), nil
}

// dex:group group-id:recovery group-label:"Resolve failure"
// dex:explanation text:"Record an operator's decision to skip the failed export."
type recordSkipped struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordSkipped) GetStepOptions() *dex.StepOptions { return lockState() }
func (recordSkipped) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	s, err := state.Get(ctx)
	if err != nil {
		return nil, err
	}
	e := s.Exports[w.Number]
	e.Status = "skipped"
	s.Exports[w.Number] = e
	s.Done++
	if err = state.Set(ctx, s); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Finish scheduling and wait for all export branches."
type finishSchedule struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (finishSchedule) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GracefulComplete(nil), nil
}
