// Package round implements the quarterly budget revision round as one Dex Flow.
package round

import (
	"errors"
	"net/url"
	"sort"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Outcomes of one department's adjustment.
const (
	OutcomeSaved     = "saved"
	OutcomeFailed    = "failed"
	OutcomeWithdrawn = "withdrawn"
)

// Progress values of a department that has no outcome yet.
const (
	ProgressChecking    = "checking-approval"
	ProgressWaitingTurn = "approved-waiting-for-turn"
	ProgressOpening     = "opening-draft"
	ProgressComputing   = "computing"
	ProgressSaving      = "saving"
)

var (
	// Departments holds one record per department (instance = escaped department name).
	// Every department's steps write only their own instance, so no lock is needed.
	Departments = dex.DefineAttributeMap[DepartmentRecord]("departments")
	RoundState  = dex.DefineAttribute[string]("round-state")
	RoundReport = dex.DefineAttribute[Report]("round-report")
	// ApplyTurn holds exactly one token: whoever consumes it may be between opening and saving a draft.
	ApplyTurn = dex.DefineChannel[Token]("apply-turn")
	// Finished gets one message per department when its outcome is recorded.
	Finished = dex.DefineChannel[Token]("department-finished")
)

type Token struct{}

type Adjustment struct {
	Department string  `json:"department"`
	AmountUSD  float64 `json:"amount_usd"`
}

type RoundInput struct {
	Adjustments []Adjustment `json:"adjustments"`
}

// DepartmentRecord is the stored state and (once final) outcome of one department.
type DepartmentRecord struct {
	Position     int     `json:"position"`
	Department   string  `json:"department"`
	AmountUSD    float64 `json:"amount_usd"`
	Progress     string  `json:"progress"`
	Outcome      string  `json:"outcome,omitempty"`
	Detail       string  `json:"detail,omitempty"`
	DraftNumber  string  `json:"draft_number,omitempty"`
	SheetVersion string  `json:"sheet_version,omitempty"`
	StartedAt    string  `json:"apply_started_at,omitempty"`
	FinishedAt   string  `json:"apply_finished_at,omitempty"`
}

type Report struct {
	Lines []DepartmentRecord `json:"departments"`
}

type Status struct {
	State       string             `json:"state"`
	Departments []DepartmentRecord `json:"departments"`
	Report      *Report            `json:"report,omitempty"`
}

// Work travels through the Steps of one department.
type Work struct {
	Position     int     `json:"position"`
	Department   string  `json:"department"`
	AmountUSD    float64 `json:"amount_usd"`
	Stage        string  `json:"stage,omitempty"` // stage about to run: open | compute | save
	StartedAt    string  `json:"started_at,omitempty"`
	HoldsTurn    bool    `json:"holds_turn,omitempty"`
	DraftNumber  string  `json:"draft_number,omitempty"`
	SheetVersion string  `json:"sheet_version,omitempty"`
	Outcome      string  `json:"outcome,omitempty"`
	Detail       string  `json:"detail,omitempty"`
}

type ReportInput struct {
	Count int `json:"count"`
}

// Key maps a department name to its AttributeMap instance name (no "/" allowed).
func Key(department string) string { return url.PathEscape(department) }

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func (w Work) record(progress string) DepartmentRecord {
	return DepartmentRecord{
		Position: w.Position, Department: w.Department, AmountUSD: w.AmountUSD, Progress: progress,
		Outcome: w.Outcome, Detail: w.Detail, DraftNumber: w.DraftNumber, SheetVersion: w.SheetVersion,
		StartedAt: w.StartedAt,
	}
}

// BudgetRoundFlow is one quarterly revision round.
type BudgetRoundFlow struct {
	dex.FlowDefaults
	svc *Services
}

func NewBudgetRoundFlow(svc *Services) *BudgetRoundFlow { return &BudgetRoundFlow{svc: svc} }

func (f *BudgetRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startRound{}),
		dex.DefineStep(checkApproval{svc: f.svc}),
		dex.DefineStep(approvalCheckFailed{}),
		dex.DefineStep(awaitApplyTurn{}),
		dex.DefineStep(openDraft{svc: f.svc}),
		dex.DefineStep(computeFigures{svc: f.svc}),
		dex.DefineStep(saveSheet{svc: f.svc}),
		dex.DefineStep(applyFailed{}),
		dex.DefineStep(recordOutcome{}),
		dex.DefineStep(compileReport{}),
	}
}

func (*BudgetRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{Departments, RoundState, RoundReport},
		Channels:   []dex.ChannelDef{ApplyTurn, Finished},
	}
}

func (f *BudgetRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
		dex.DefineRPC(f.GetRoundStatus, &dex.RPCOptions{
			LoadAttributeMaps: []dex.AttributeDef{Departments},
		}),
	}
}

// GetRoundStatus is read-only: round state, every department's record, and the report once complete.
func (*BudgetRoundFlow) GetRoundStatus(ctx dex.Context, _ dex.None) (*dex.RPCResult[Status], error) {
	st := Status{State: "starting"}
	if s, err := RoundState.Get(ctx); err == nil {
		st.State = s
	} else if !isNotFound(err) {
		return nil, err
	}
	for _, k := range Departments.AllInstanceKeys(ctx) {
		rec, err := Departments.Get(ctx, k)
		if err != nil {
			return nil, err
		}
		st.Departments = append(st.Departments, rec)
	}
	sort.Slice(st.Departments, func(i, j int) bool { return st.Departments[i].Position < st.Departments[j].Position })
	if rep, err := RoundReport.Get(ctx); err == nil {
		st.Report = &rep
	} else if !isNotFound(err) {
		return nil, err
	}
	return &dex.RPCResult[Status]{Output: st}, nil
}

func (*BudgetRoundFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:round-state value-type:string editable:false description:"Round state" ui-slot:status
func (*BudgetRoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := RoundState.Get(ctx)
	if err != nil {
		if !isNotFound(err) {
			return nil, err
		}
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"round-state": nil}}, nil
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"round-state": state}}, nil
}

func isNotFound(err error) bool {
	var nf *dex.AttributeNotFoundError
	return errors.As(err, &nf)
}

// ---- Steps ----

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Seeds the round, puts the single apply token in place, and fans out one approval check per department."
type startRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (startRound) Execute(ctx dex.Context, in RoundInput) (*dex.StepDecision, error) {
	if len(in.Adjustments) == 0 {
		if err := RoundState.Set(ctx, "completed"); err != nil {
			return nil, err
		}
		if err := RoundReport.Set(ctx, Report{Lines: []DepartmentRecord{}}); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(Report{Lines: []DepartmentRecord{}}), nil
	}
	if err := RoundState.Set(ctx, "running"); err != nil {
		return nil, err
	}
	if err := ApplyTurn.Publish(ctx, Token{}); err != nil {
		return nil, err
	}
	moves := make([]dex.StepMovement, 0, len(in.Adjustments)+1)
	for i, a := range in.Adjustments {
		w := Work{Position: i, Department: a.Department, AmountUSD: a.AmountUSD}
		if err := Departments.Set(ctx, Key(a.Department), w.record(ProgressChecking)); err != nil {
			return nil, err
		}
		moves = append(moves, dex.MovementOf(checkApproval{}, w))
	}
	moves = append(moves, dex.MovementOf(compileReport{}, ReportInput{Count: len(in.Adjustments)}))
	return dex.GoToMany(moves...), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Asks the department's approval service whether the adjustment may be applied; all departments are checked in parallel."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[Work]
	svc *Services
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		// The service answers within 4 hours.
		ExecuteMethodTimeout: 5 * time.Hour,
		HeartbeatTimeout:     5 * time.Hour,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 2, InitialInterval: 5 * time.Second, TotalDuration: 12 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(approvalCheckFailed{}, nil),
	}
}

func (s checkApproval) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	result, err := s.svc.Check(ctx, w.Department, w.AmountUSD) // read-only, safe to repeat
	if err != nil {
		return nil, err
	}
	if result != "passed" {
		w.Outcome, w.Detail = OutcomeFailed, "approval check did not pass (result: "+result+")"
		return dex.GoTo(recordOutcome{}, w), nil
	}
	return dex.GoTo(awaitApplyTurn{}, w), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Records that the approval check itself failed twice, so the adjustment is marked failed without blocking others."
type approvalCheckFailed struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (approvalCheckFailed) Execute(_ dex.Context, w Work) (*dex.StepDecision, error) {
	w.Outcome, w.Detail = OutcomeFailed, "approval check failed after 2 attempts"
	return dex.GoTo(recordOutcome{}, w), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Waits for the single apply token so only one adjustment at a time is between opening a draft and saving it."
type awaitApplyTurn struct {
	dex.StepDefaults
}

func (awaitApplyTurn) WaitFor(dex.Context, Work) (*dex.Wait, error) {
	return dex.Until(ApplyTurn.ForOne()), nil
}

func (awaitApplyTurn) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	w.HoldsTurn, w.Stage, w.StartedAt = true, "open", now()
	if err := Departments.Set(ctx, Key(w.Department), w.record(ProgressOpening)); err != nil {
		return nil, err
	}
	return dex.GoTo(openDraft{}, w), nil
}

// Each apply stage: 2 attempts in total, then the adjustment is recorded as failed.
func applyRetry() *dex.RetryPolicy {
	return &dex.RetryPolicy{MaximumAttempts: 2, InitialInterval: 2 * time.Second, TotalDuration: time.Hour}
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Opens a revision draft in the spreadsheet service for the department's adjustment."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[Work]
	svc *Services
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry:         applyRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(applyFailed{}, nil),
	}
}

func (s openDraft) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	draft, err := s.svc.OpenDraft(ctx, w.Department, w.AmountUSD)
	if err != nil {
		return nil, err
	}
	w.DraftNumber, w.Stage = draft, "compute"
	if err := Departments.Set(ctx, Key(w.Department), w.record(ProgressComputing)); err != nil {
		return nil, err
	}
	return dex.GoTo(computeFigures{}, w), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Computes the revised figures in the open draft; an obsolete adjustment is withdrawn and nothing is saved."
type computeFigures struct {
	dex.StepDefaultsNoWaitFor[Work]
	svc *Services
}

func (computeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     10 * time.Minute,
		ExecuteRetry:         applyRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(applyFailed{}, nil),
	}
}

func (s computeFigures) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	if err := s.svc.Compute(ctx, w.Department); err != nil {
		if errors.Is(err, ErrObsolete) {
			w.Outcome, w.Detail = OutcomeWithdrawn, "adjustment reported obsolete while computing"
			return dex.GoTo(recordOutcome{}, w), nil
		}
		return nil, err
	}
	w.Stage = "save"
	if err := Departments.Set(ctx, Key(w.Department), w.record(ProgressSaving)); err != nil {
		return nil, err
	}
	return dex.GoTo(saveSheet{}, w), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Saves the computed draft as the revised budget sheet."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[Work]
	svc *Services
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry:         applyRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(applyFailed{}, nil),
	}
}

func (s saveSheet) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	v, err := s.svc.Save(ctx, w.Department)
	if err != nil {
		return nil, err
	}
	w.SheetVersion, w.Outcome = v, OutcomeSaved
	return dex.GoTo(recordOutcome{}, w), nil
}

// dex:group group-id:apply-failure group-label:"Apply failure"
// dex:explanation text:"Records that a stage of applying the adjustment failed twice; the adjustment is failed and the turn is handed on."
type applyFailed struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (applyFailed) Execute(_ dex.Context, w Work) (*dex.StepDecision, error) {
	w.Outcome = OutcomeFailed
	w.Detail = "stage '" + w.Stage + "' failed after 2 attempts"
	return dex.GoTo(recordOutcome{}, w), nil
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Stores the department's final outcome and, if it held the apply token, returns the token for the next department."
type recordOutcome struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordOutcome) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	rec := w.record("done")
	if w.HoldsTurn {
		rec.FinishedAt = now()
	}
	if err := Departments.Set(ctx, Key(w.Department), rec); err != nil {
		return nil, err
	}
	if err := Finished.Publish(ctx, Token{}); err != nil {
		return nil, err
	}
	if w.HoldsTurn { // every exit that held the token returns it, in the same commit
		if err := ApplyTurn.Publish(ctx, Token{}); err != nil {
			return nil, err
		}
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Waits until every department has an outcome, then builds the round report and completes the round."
type compileReport struct {
	dex.StepDefaults
}

func (compileReport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMaps: []dex.AttributeDef{Departments}}
}

func (compileReport) WaitFor(_ dex.Context, in ReportInput) (*dex.Wait, error) {
	return dex.Until(Finished.ForN(in.Count)), nil
}

func (compileReport) Execute(ctx dex.Context, in ReportInput) (*dex.StepDecision, error) {
	rep := Report{Lines: []DepartmentRecord{}}
	for _, k := range Departments.AllInstanceKeys(ctx) {
		rec, err := Departments.Get(ctx, k)
		if err != nil {
			return nil, err
		}
		rep.Lines = append(rep.Lines, rec)
	}
	sort.Slice(rep.Lines, func(i, j int) bool { return rep.Lines[i].Position < rep.Lines[j].Position })
	if err := RoundReport.Set(ctx, rep); err != nil {
		return nil, err
	}
	if err := RoundState.Set(ctx, "completed"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(rep), nil
}
