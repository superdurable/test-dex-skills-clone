package parking

import (
	"crypto/sha256"
	"fmt"
	"os"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Summary counts scheduled slots separately from slots resolved by booking or skip.
type Summary struct {
	Total  int `json:"total"`
	Issued int `json:"issued"`
	Done   int `json:"done"`
}
type Failure struct {
	Export int    `json:"export"`
	Reason string `json:"reason"`
}
type Snapshot struct {
	Summary  Summary   `json:"summary"`
	Failures []Failure `json:"failures"`
}
type Decision struct {
	Export int  `json:"export"`
	Retry  bool `json:"retry"`
}

var summary = dex.DefineAttribute[Summary]("summary")
var failures = dex.DefineAttributeMap[Failure]("failures")
var scheduleAction = dex.DefineChannel[string]("schedule-action")
var recoveryAction = dex.DefineChannelMap[bool]("recovery-action")

func key(n int) string          { return fmt.Sprintf("%09d", n) }
func lock() []dex.AttributeLock { return []dex.AttributeLock{dex.LockAttribute(summary)} }

// FixedTakings and FixedBooking stand in for the meter and treasury services.
func FixedTakings(_ int) (int64, error) { return 10000, nil }
func FixedBooking(_ string, _ int64, n int) error {
	if os.Getenv("PARKING_REJECT_EXPORT") == strconv.Itoa(n) {
		return fmt.Errorf("fixed ledger rejection for export %d", n)
	}
	return nil
}

type AgreementFlow struct{ dex.FlowDefaults }

func (*AgreementFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(begin{}), dex.DefineStep(schedule{}), dex.DefineStep(book{}), dex.DefineStep(booked{}), dex.DefineStep(failed{}), dex.DefineStep(resolve{})}
}
func (f *AgreementFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.ExportNow, nil), dex.DefineRPC(f.SkipNext, nil), dex.DefineRPC(f.DecideFailure, &dex.RPCOptions{LockAttributes: lock(), LoadAttributeMaps: []dex.AttributeDef{failures}}), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil), dex.DefineRPC(f.ReadState, &dex.RPCOptions{LoadAttributeMaps: []dex.AttributeDef{failures}})}
}
func (*AgreementFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{summary, failures}, Channels: []dex.ChannelDef{scheduleAction, recoveryAction}}
}
func (*AgreementFlow) ExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := scheduleAction.Publish(ctx, "run"); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*AgreementFlow) SkipNext(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := scheduleAction.Publish(ctx, "skip"); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*AgreementFlow) DecideFailure(ctx dex.Context, d Decision) (*dex.RPCResult[dex.None], error) {
	if _, err := failures.Get(ctx, key(d.Export)); err != nil {
		return nil, fmt.Errorf("export %d is not awaiting a decision: %w", d.Export, err)
	}
	if err := failures.Delete(ctx, key(d.Export)); err != nil {
		return nil, err
	}
	if err := recoveryAction.Publish(ctx, key(d.Export), d.Retry); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*AgreementFlow) ReadState(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	s, err := summary.Get(ctx)
	if err != nil {
		return nil, err
	}
	v := Snapshot{Summary: s}
	for _, k := range failures.AllInstanceKeys(ctx) {
		f, e := failures.Get(ctx, k)
		if e != nil {
			return nil, e
		}
		v.Failures = append(v.Failures, f)
	}
	return &dex.RPCResult[Snapshot]{Output: v}, nil
}

// dex:group group-id:agreement group-label:"Agreement"
// dex:explanation text:"Initialize the agreement and arm its first export."
type begin struct{ dex.StepDefaultsNoWaitFor[int] }

func (begin) Execute(ctx dex.Context, n int) (*dex.StepDecision, error) {
	if n <= 0 {
		return dex.ForceFail("export count must be positive"), nil
	}
	if err := summary.Set(ctx, Summary{Total: n}); err != nil {
		return nil, err
	}
	return dex.GoTo(schedule{}, 1), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next six-hour slot or an operator action."
type schedule struct{ dex.StepDefaults }

func (schedule) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lock()}
}
func (schedule) WaitFor(_ dex.Context, _ int) (*dex.Wait, error) {
	return dex.AnyOf(scheduleAction.ForOne(), dex.Timer(6*time.Hour)), nil
}
func (schedule) Execute(ctx dex.Context, n int) (*dex.StepDecision, error) {
	actions, err := scheduleAction.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(actions) == 0 && !ctx.HasTimerFired() {
		return nil, fmt.Errorf("schedule woke without a decision")
	}
	s, err := summary.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Issued++
	skip := len(actions) > 0 && actions[0] == "skip"
	if skip {
		s.Done++
	}
	if err = summary.Set(ctx, s); err != nil {
		return nil, err
	}
	if s.Done == s.Total {
		return dex.GracefulComplete(nil), nil
	}
	moves := []dex.StepMovement{}
	if n < s.Total {
		moves = append(moves, dex.MovementOf(schedule{}, n+1))
	}
	if !skip {
		moves = append(moves, dex.MovementOf(book{}, n))
	}
	if len(moves) == 0 {
		return dex.DeadEnd(), nil
	}
	return dex.GoToMany(moves...), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Calculate the export and book it with a stable reference."
type book struct{ dex.StepDefaultsNoWaitFor[int] }

func (book) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 2 * time.Hour, HeartbeatTimeout: 2 * time.Hour, ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: 4 * time.Second, MaximumAttempts: 3}, ExecuteFailure: dex.ProceedToOnExecuteFailure(failed{}, nil)}
}
func (book) Execute(ctx dex.Context, n int) (*dex.StepDecision, error) {
	amount, err := FixedTakings(n)
	if err != nil {
		return nil, err
	}
	ref := fmt.Sprintf("%x-%d", sha256.Sum256([]byte(ctx.FlowID())), n)
	if err = FixedBooking(ref, amount, n); err != nil {
		return nil, err
	}
	return dex.GoTo(booked{}, n), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record a successful treasury booking."
type booked struct{ dex.StepDefaultsNoWaitFor[int] }

func (booked) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lock()}
}
func (booked) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	s, err := summary.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Done++
	if err = summary.Set(ctx, s); err != nil {
		return nil, err
	}
	if s.Done == s.Total {
		return dex.GracefulComplete(nil), nil
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Record the exhausted export failure for an operator."
type failed struct{ dex.StepDefaultsNoWaitFor[int] }

func (failed) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lock()}
}
func (failed) Execute(ctx dex.Context, n int) (*dex.StepDecision, error) {
	reason := "unknown failure"
	if e := ctx.RecoveryError(); e != nil {
		reason = e.ErrorType + ": " + e.Detail
	}
	if err := failures.Set(ctx, key(n), Failure{Export: n, Reason: reason}); err != nil {
		return nil, err
	}
	return dex.GoTo(resolve{}, n), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Wait for the decision on this individual failed export."
type resolve struct{ dex.StepDefaults }

func (resolve) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lock()}
}
func (resolve) WaitFor(_ dex.Context, n int) (*dex.Wait, error) {
	return dex.Until(recoveryAction.ForOne(key(n))), nil
}
func (resolve) Execute(ctx dex.Context, n int) (*dex.StepDecision, error) {
	decisions, err := recoveryAction.GetConditionResults(ctx, key(n))
	if err != nil {
		return nil, err
	}
	if len(decisions) != 1 {
		return nil, fmt.Errorf("missing recovery decision")
	}
	if decisions[0] {
		return dex.GoTo(book{}, n), nil
	}
	s, err := summary.Get(ctx)
	if err != nil {
		return nil, err
	}
	s.Done++
	if err = summary.Set(ctx, s); err != nil {
		return nil, err
	}
	if s.Done == s.Total {
		return dex.GracefulComplete(nil), nil
	}
	return dex.DeadEnd(), nil
}

func (*AgreementFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*AgreementFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
