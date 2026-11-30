package budget

import (
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	OutcomeSaved     = "saved"
	OutcomeFailed    = "failed"
	OutcomeWithdrawn = "withdrawn"
)

type Adjustment struct {
	Department string  `json:"department"`
	AmountUSD  float64 `json:"amountUsd"`
}

// DepartmentOutcome is the final result of one department's adjustment.
// StartedAt/FinishedAt bound the apply phase (slot acquired .. saved/failed/withdrawn);
// they are nil when the adjustment never reached the apply phase.
type DepartmentOutcome struct {
	Department   string     `json:"department"`
	AmountUSD    float64    `json:"amountUsd"`
	Outcome      string     `json:"outcome"`
	Reason       string     `json:"reason,omitempty"`
	SheetVersion string     `json:"sheetVersion,omitempty"`
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	FinishedAt   *time.Time `json:"finishedAt,omitempty"`
}

type Report struct {
	RoundID string              `json:"roundId"`
	Entries []DepartmentOutcome `json:"entries"`
	Text    string              `json:"text"`
}

// DepartmentState is the live state of one department, for status reads.
type DepartmentState struct {
	Department string     `json:"department"`
	AmountUSD  float64    `json:"amountUsd"`
	Stage      string     `json:"stage"`
	Outcome    string     `json:"outcome,omitempty"`
	Reason     string     `json:"reason,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

type RoundState struct {
	Status      string            `json:"status"` // in-progress | complete
	Departments []DepartmentState `json:"departments"`
	Report      *Report           `json:"report,omitempty"`
}

type RoundInput struct {
	Adjustments []Adjustment `json:"adjustments"`
}

// Work is the input of every per-department Step, so failure routes get the same input.
type Work struct {
	Department string        `json:"department"`
	AmountUSD  float64       `json:"amountUsd"`
	StartedAt  *time.Time    `json:"startedAt,omitempty"`
	Round      dex.JoinRound `json:"round"`
}

type ReportInput struct {
	Order []string      `json:"order"`
	Round dex.JoinRound `json:"round"`
}

var (
	// Done collects one outcome per department.
	Done = dex.DefineJoin[DepartmentOutcome]("department-done")
	// Slot holds the single token that serializes draft-open..save across departments.
	Slot             = dex.DefineChannel[string]("apply-slot")
	DepartmentStates = dex.DefineAttributeMap[DepartmentState]("department-states")
	RoundStatus      = dex.DefineAttribute[string]("round-status")
	RoundReport      = dex.DefineAttribute[Report]("round-report")
)

// StateKey makes a department name usable as a map instance key.
func StateKey(department string) string { return url.PathEscape(department) }

func setState(ctx dex.Context, w Work, stage string) error {
	return DepartmentStates.Set(ctx, StateKey(w.Department), DepartmentState{
		Department: w.Department, AmountUSD: w.AmountUSD, Stage: stage, StartedAt: w.StartedAt,
	})
}

func finish(ctx dex.Context, w Work, outcome, reason string, version string, releaseSlot bool) (*dex.StepDecision, error) {
	now := time.Now().UTC()
	result := DepartmentOutcome{
		Department: w.Department, AmountUSD: w.AmountUSD, Outcome: outcome, Reason: reason,
		SheetVersion: version, StartedAt: w.StartedAt,
	}
	if w.StartedAt != nil {
		result.FinishedAt = &now
	}
	if err := DepartmentStates.Set(ctx, StateKey(w.Department), DepartmentState{
		Department: w.Department, AmountUSD: w.AmountUSD, Stage: "done", Outcome: outcome, Reason: reason,
		StartedAt: result.StartedAt, FinishedAt: result.FinishedAt,
	}); err != nil {
		return nil, err
	}
	if releaseSlot {
		if err := Slot.Publish(ctx, "slot"); err != nil {
			return nil, err
		}
	}
	return Done.EndBranch(ctx, w.Round, result)
}

func retry2(initial time.Duration, total time.Duration) *dex.RetryPolicy {
	return &dex.RetryPolicy{InitialInterval: initial, BackoffCoefficient: 2, MaximumAttempts: 2, TotalDuration: total}
}

// BudgetRoundFlow is one quarterly revision round.
type BudgetRoundFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewBudgetRoundFlow(services *Services) *BudgetRoundFlow {
	return &BudgetRoundFlow{services: services}
}

func (f *BudgetRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openRound{}),
		dex.DefineStep(checkApproval{services: f.services}),
		dex.DefineStep(awaitTurn{}),
		dex.DefineStep(openDraft{services: f.services}),
		dex.DefineStep(computeFigures{services: f.services}),
		dex.DefineStep(saveSheet{services: f.services}),
		dex.DefineStep(recordNotApplied{}),
		dex.DefineStep(recordApplyFailed{}),
		dex.DefineStep(writeReport{}),
	}
}

func (*BudgetRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{DepartmentStates, RoundStatus, RoundReport},
		Channels:   []dex.ChannelDef{Slot, Done},
	}
}

func (f *BudgetRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetRoundState, &dex.RPCOptions{LoadAttributeMaps: []dex.AttributeDef{DepartmentStates}}),
	}
}

// GetRoundState is a read-only RPC returning every department's live state and the report.
func (*BudgetRoundFlow) GetRoundState(ctx dex.Context, _ dex.None) (*dex.RPCResult[RoundState], error) {
	state := RoundState{Status: "in-progress"}
	if status, err := RoundStatus.Get(ctx); err == nil {
		state.Status = status
	} else {
		var nf *dex.AttributeNotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
	}
	for _, key := range DepartmentStates.AllInstanceKeys(ctx) {
		ds, err := DepartmentStates.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		state.Departments = append(state.Departments, ds)
	}
	sort.Slice(state.Departments, func(i, j int) bool { return state.Departments[i].Department < state.Departments[j].Department })
	if report, err := RoundReport.Get(ctx); err == nil {
		state.Report = &report
	} else {
		var nf *dex.AttributeNotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
	}
	return &dex.RPCResult[RoundState]{Output: state}, nil
}

// ---- Steps ----

// dex:group Round
// dex:explanation text:"Records every department, creates the single apply slot and starts all approval checks in parallel."
type openRound struct{ dex.StepDefaultsNoWaitFor[RoundInput] }

func (openRound) Execute(ctx dex.Context, in RoundInput) (*dex.StepDecision, error) {
	if err := RoundStatus.Set(ctx, "in-progress"); err != nil {
		return nil, err
	}
	if err := Slot.Publish(ctx, "slot"); err != nil {
		return nil, err
	}
	order := make([]string, 0, len(in.Adjustments))
	builders := make([]func(dex.JoinRound) dex.StepMovement, 0, len(in.Adjustments))
	for _, adj := range in.Adjustments {
		adj := adj
		order = append(order, adj.Department)
		if err := setState(ctx, Work{Department: adj.Department, AmountUSD: adj.AmountUSD}, "awaiting-approval"); err != nil {
			return nil, err
		}
		builders = append(builders, func(r dex.JoinRound) dex.StepMovement {
			return dex.MovementOf(checkApproval{}, Work{Department: adj.Department, AmountUSD: adj.AmountUSD, Round: r})
		})
	}
	movements, err := Done.Fork(ctx, builders, func(r dex.JoinRound) dex.StepMovement {
		return dex.MovementOf(writeReport{}, ReportInput{Order: order, Round: r})
	})
	if err != nil {
		return nil, err
	}
	return dex.GoToMany(movements...), nil
}

// dex:group Approval
// dex:explanation text:"Asks the department's approval service whether the adjustment may be applied."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[Work]
	services *Services
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 4*time.Hour + 30*time.Minute,
		HeartbeatTimeout:     4*time.Hour + 30*time.Minute,
		ExecuteRetry:         retry2(time.Second, 24*time.Hour),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordNotApplied{}, nil),
	}
}

func (s checkApproval) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	result, err := s.services.Check(ctx, w.Department, w.AmountUSD)
	if err != nil {
		return nil, err
	}
	if result != "passed" {
		return finish(ctx, w, OutcomeFailed, "approval not granted: "+result, "", false)
	}
	if err := setState(ctx, w, "approved-waiting-for-turn"); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitTurn{}, w), nil
}

// dex:group Apply
// dex:explanation text:"Waits for the single apply slot so only one adjustment is between draft and save."
type awaitTurn struct{ dex.StepDefaults }

func (awaitTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteFailure: dex.ProceedToOnExecuteFailure(recordApplyFailed{}, nil)}
}

func (awaitTurn) WaitFor(_ dex.Context, _ Work) (*dex.Wait, error) {
	return dex.Until(Slot.ForOne()), nil
}

func (awaitTurn) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	started := time.Now().UTC()
	w.StartedAt = &started
	if err := setState(ctx, w, "opening-draft"); err != nil {
		return nil, err
	}
	return dex.GoTo(openDraft{}, w), nil
}

// dex:group Apply
// dex:explanation text:"Opens a revision draft in the spreadsheet service."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[Work]
	services *Services
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         retry2(time.Second, time.Hour),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailed{}, nil),
	}
}

func (s openDraft) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	if err := s.services.OpenDraft(ctx, w.Department, w.AmountUSD); err != nil {
		return nil, err
	}
	if err := setState(ctx, w, "computing"); err != nil {
		return nil, err
	}
	return dex.GoTo(computeFigures{}, w), nil
}

// dex:group Apply
// dex:explanation text:"Computes the revised figures in the open draft; an obsolete adjustment is withdrawn."
type computeFigures struct {
	dex.StepDefaultsNoWaitFor[Work]
	services *Services
}

func (computeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     10 * time.Minute,
		ExecuteRetry:         retry2(time.Second, time.Hour),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailed{}, nil),
	}
}

func (s computeFigures) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	err := s.services.Compute(ctx, w.Department)
	if errors.Is(err, ErrObsolete) {
		return finish(ctx, w, OutcomeWithdrawn, "adjustment reported obsolete", "", true)
	}
	if err != nil {
		return nil, err
	}
	if err := setState(ctx, w, "saving"); err != nil {
		return nil, err
	}
	return dex.GoTo(saveSheet{}, w), nil
}

// dex:group Apply
// dex:explanation text:"Saves the computed draft as the revised budget sheet and frees the apply slot."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[Work]
	services *Services
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         retry2(time.Second, time.Hour),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailed{}, nil),
	}
}

func (s saveSheet) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	version, err := s.services.Save(ctx, w.Department)
	if err != nil {
		return nil, err
	}
	return finish(ctx, w, OutcomeSaved, "", version, true)
}

func failureReason(ctx dex.Context, prefix string) string {
	if info := ctx.RecoveryError(); info != nil {
		return prefix + ": " + info.Detail
	}
	return prefix
}

// dex:group Outcome
// dex:explanation text:"Records a failed adjustment that never held the apply slot."
type recordNotApplied struct{ dex.StepDefaultsNoWaitFor[Work] }

func (recordNotApplied) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	return finish(ctx, w, OutcomeFailed, failureReason(ctx, "approval check failed after 2 attempts"), "", false)
}

// dex:group Outcome
// dex:explanation text:"Records a failed adjustment and returns the apply slot so others continue."
type recordApplyFailed struct{ dex.StepDefaultsNoWaitFor[Work] }

func (recordApplyFailed) Execute(ctx dex.Context, w Work) (*dex.StepDecision, error) {
	return finish(ctx, w, OutcomeFailed, failureReason(ctx, "stage failed after 2 attempts"), "", true)
}

// dex:group Outcome
// dex:explanation text:"Waits for every department outcome and publishes the round report."
type writeReport struct{ dex.StepDefaults }

func (writeReport) WaitFor(_ dex.Context, in ReportInput) (*dex.Wait, error) {
	return dex.Until(Done.ForAllBranches(in.Round)), nil
}

func (writeReport) Execute(ctx dex.Context, in ReportInput) (*dex.StepDecision, error) {
	results, err := Done.BranchResults(ctx, in.Round)
	if err != nil {
		return nil, err
	}
	byDept := map[string]DepartmentOutcome{}
	for _, r := range results {
		byDept[r.Department] = r
	}
	report := Report{RoundID: ctx.FlowID()}
	for _, d := range in.Order {
		if r, ok := byDept[d]; ok {
			report.Entries = append(report.Entries, r)
		}
	}
	report.Text = renderReport(report)
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	if err := RoundStatus.Set(ctx, "complete"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(report), nil
}

func renderReport(r Report) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Budget revision round %s\n", r.RoundID)
	counts := map[string]int{}
	for _, e := range r.Entries {
		counts[e.Outcome]++
		started, finished := "-", "-"
		if e.StartedAt != nil {
			started = e.StartedAt.Format(time.RFC3339)
		}
		if e.FinishedAt != nil {
			finished = e.FinishedAt.Format(time.RFC3339)
		}
		fmt.Fprintf(&b, "- %s (%.2f USD): %s; started %s; finished %s", e.Department, e.AmountUSD, strings.ToUpper(e.Outcome), started, finished)
		if e.SheetVersion != "" {
			fmt.Fprintf(&b, "; sheet version %s", e.SheetVersion)
		}
		if e.Reason != "" {
			fmt.Fprintf(&b, "; %s", e.Reason)
		}
		b.WriteString("\n")
	}
	fmt.Fprintf(&b, "Totals: %d saved, %d failed, %d withdrawn\n", counts[OutcomeSaved], counts[OutcomeFailed], counts[OutcomeWithdrawn])
	return b.String()
}
