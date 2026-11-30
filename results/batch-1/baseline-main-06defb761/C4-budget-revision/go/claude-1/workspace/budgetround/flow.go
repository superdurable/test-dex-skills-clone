// Package budgetround is the quarterly regional budget revision round.
//
// Design (one Flow per round, Flow ID "budget-round-<roundID>"):
//
//	startRound ──► checkApproval (one parallel Step per department, hours long)
//	          │          │ approved: publish to ApprovedQueue        │ rejected/failed
//	          │          ▼                                           ▼
//	          └──► awaitApproved ─► openDraft ─► computeFigures ─► saveSheet ─► recordOutcome
//	                  ▲  (single serial lane)                                       │
//	                  └───────────────────────────────────────────────────────────────┘
//	every path ends in resolve(): outcome recorded; the last one leads to publishReport.
//
// Mutual exclusion: exactly one "lane" Step chain exists (awaitApproved loops
// back to itself only after an adjustment is resolved), so at most one
// adjustment sits between open-draft and save. Checks run in parallel and only
// enqueue into the ApprovedQueue Channel, which feeds the lane in arrival order.
//
// Each stage is its own Step with 2 attempts; exhausting them routes to
// recordStageFailure ("failed"). A save retry never recomputes because save is
// its own Step. An obsolete compute result routes to "withdrawn" without save.
// Failed or withdrawn adjustments go back to the lane, so they never block others.
package budgetround

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	OutcomeSaved     = "saved"
	OutcomeFailed    = "failed"
	OutcomeWithdrawn = "withdrawn"

	StatusRunning  = "running"
	StatusComplete = "complete"

	stageCheck   = "approval check"
	stageOpen    = "open draft"
	stageCompute = "compute"
	stageSave    = "save"
)

// RoundInput starts a round: one adjustment per department head.
type RoundInput struct {
	RoundID     string       `json:"roundId"`
	Adjustments []Adjustment `json:"adjustments"`
}

// Work carries one adjustment between Steps.
type Work struct {
	Adjustment      Adjustment `json:"adjustment"`
	Stage           string     `json:"stage"`
	DraftID         string     `json:"draftId,omitempty"`
	NewBalanceCents int64      `json:"newBalanceCents,omitempty"`
	StartedAt       *time.Time `json:"startedAt,omitempty"`
	Outcome         string     `json:"outcome,omitempty"`
	Reason          string     `json:"reason,omitempty"`
}

// DepartmentOutcome is the recorded result for one department.
type DepartmentOutcome struct {
	Department string     `json:"department"`
	Outcome    string     `json:"outcome"`
	Reason     string     `json:"reason,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`  // nil: never reached the apply stage
	FinishedAt *time.Time `json:"finishedAt,omitempty"` // nil: never reached the apply stage
}

// RoundReport is the Flow output and the read result.
type RoundReport struct {
	RoundID  string              `json:"roundId"`
	Outcomes []DepartmentOutcome `json:"outcomes"`
	Text     string              `json:"text"`
}

var (
	// dex:indexed-attribute attribute-key:round-status index-key:keyword1 index-type:keyword value-type:string description:"Round status"
	RoundStatus = dex.DefineAttribute[string]("round-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	RoundReportText = dex.DefineAttribute[string]("round-report")
	RoundID         = dex.DefineAttribute[string]("round-id")
	DepartmentTotal = dex.DefineAttribute[int64]("department-total")
	ResolvedCount   = dex.DefineAttribute[int64]("resolved-count")
	Outcomes        = dex.DefineAttributeMap[DepartmentOutcome]("department-outcomes")
	ApprovedQueue   = dex.DefineChannel[Work]("approved-adjustments")
)

type BudgetRevisionRoundFlow struct {
	dex.FlowDefaults
	approvals ApprovalService
	sheet     SpreadsheetService
}

func NewBudgetRevisionRoundFlow(approvals ApprovalService, sheet SpreadsheetService) *BudgetRevisionRoundFlow {
	return &BudgetRevisionRoundFlow{approvals: approvals, sheet: sheet}
}

func (flow *BudgetRevisionRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startRound{}),
		dex.DefineStep(checkApproval{approvals: flow.approvals}),
		dex.DefineStep(awaitApproved{}),
		dex.DefineStep(openDraft{sheet: flow.sheet}),
		dex.DefineStep(computeFigures{sheet: flow.sheet}),
		dex.DefineStep(saveSheet{sheet: flow.sheet}),
		dex.DefineStep(recordOutcome{}),
		dex.DefineStep(recordStageFailure{}),
		dex.DefineStep(publishReport{}),
	}
}

func (*BudgetRevisionRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundStatus, RoundReportText, RoundID, DepartmentTotal, ResolvedCount, Outcomes},
		Channels:   []dex.ChannelDef{ApprovedQueue},
	}
}

func (flow *BudgetRevisionRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.GetRoundOutcomes, &dex.RPCOptions{
			LoadAttributeMaps: []dex.AttributeDef{Outcomes},
		}),
	}
}

func stepRetry() *dex.RetryPolicy {
	// Two attempts in total: after the second failure the adjustment is "failed".
	return &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 2}
}

func idempotencyKey(ctx dex.Context) string { return ctx.FlowID() + "/" + ctx.StepExecutionID() }

// --- start ---------------------------------------------------------------

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Start one approval check per department and open the serial apply lane."
type startRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (startRound) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	seen := map[string]bool{}
	for _, a := range input.Adjustments {
		if a.Department == "" || strings.Contains(a.Department, "/") || seen[a.Department] {
			return dex.ForceFail(fmt.Sprintf("invalid or duplicate department %q", a.Department)), nil
		}
		seen[a.Department] = true
	}
	if err := RoundID.Set(ctx, input.RoundID); err != nil {
		return nil, err
	}
	if err := DepartmentTotal.Set(ctx, int64(len(input.Adjustments))); err != nil {
		return nil, err
	}
	if err := ResolvedCount.Set(ctx, 0); err != nil {
		return nil, err
	}
	if err := RoundStatus.Set(ctx, StatusRunning); err != nil {
		return nil, err
	}
	if len(input.Adjustments) == 0 {
		return dex.GoTo(publishReport{}, nil), nil
	}
	moves := []dex.StepMovement{dex.MovementOf(awaitApproved{}, nil)}
	for _, a := range input.Adjustments {
		moves = append(moves, dex.MovementOf(checkApproval{}, Work{Adjustment: a, Stage: stageCheck}))
	}
	return dex.GoToMany(moves...), nil
}

// --- approval check (parallel, per department) ---------------------------

// dex:group group-id:check group-label:"Approval check"
// dex:explanation text:"Ask the department's approval service to check the adjustment and queue it for applying when it passes."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[Work]
	approvals ApprovalService
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 12 * time.Hour,
		HeartbeatTimeout:     12 * time.Hour, // one blocking provider call, no heartbeat loop needed
		ExecuteRetry:         stepRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordStageFailure{}, nil),
	}
}

func (step checkApproval) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	approved, err := step.approvals.CheckAdjustment(ctx, work.Adjustment)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if !approved {
		work.Outcome, work.Reason = OutcomeFailed, "approval check rejected the adjustment"
		return dex.GoTo(recordOutcome{}, work), nil
	}
	work.Stage = stageOpen
	if err := ApprovedQueue.Publish(ctx, work); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// --- serial apply lane ---------------------------------------------------

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Take the next approved adjustment, one at a time, and mark when applying starts."
type awaitApproved struct {
	dex.StepDefaults
}

func (awaitApproved) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(ApprovedQueue.ForOne()), nil
}

func (awaitApproved) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	queued, err := ApprovedQueue.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(queued) != 1 {
		return nil, fmt.Errorf("expected one approved adjustment, got %d", len(queued))
	}
	work := queued[0]
	started := time.Now().UTC()
	work.StartedAt = &started
	work.Stage = stageOpen
	return dex.GoTo(openDraft{}, work), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[Work]
	sheet SpreadsheetService
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute, // one blocking provider call, no heartbeat loop needed
		ExecuteRetry:         stepRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordStageFailure{}, nil),
	}
}

func (step openDraft) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	draftID, err := step.sheet.OpenDraft(ctx, idempotencyKey(ctx), work.Adjustment)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	work.DraftID, work.Stage = draftID, stageCompute
	return dex.GoTo(computeFigures{}, work), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Compute the revised figures, or withdraw the adjustment if the service reports it obsolete."
type computeFigures struct {
	dex.StepDefaultsNoWaitFor[Work]
	sheet SpreadsheetService
}

func (computeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Minute,
		HeartbeatTimeout:     30 * time.Minute, // one blocking provider call, no heartbeat loop needed
		ExecuteRetry:         stepRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordStageFailure{}, nil),
	}
}

func (step computeFigures) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	result, err := step.sheet.Compute(ctx, work.DraftID, work.Adjustment)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if result.Obsolete {
		work.Outcome, work.Reason = OutcomeWithdrawn, "adjustment reported obsolete while computing"
		return dex.GoTo(recordOutcome{}, work), nil
	}
	work.NewBalanceCents, work.Stage = result.NewBalanceCents, stageSave
	return dex.GoTo(saveSheet{}, work), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Save the revised sheet, retrying the save without computing again."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[Work]
	sheet SpreadsheetService
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute, // one blocking provider call, no heartbeat loop needed
		ExecuteRetry:         stepRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordStageFailure{}, nil),
	}
}

func (step saveSheet) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	if err := step.sheet.Save(ctx, idempotencyKey(ctx), work.DraftID, work.NewBalanceCents, work.Adjustment); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	work.Outcome = OutcomeSaved
	return dex.GoTo(recordOutcome{}, work), nil
}

// --- outcomes ------------------------------------------------------------

// The counter lock is held only by these two Steps, which make no provider calls.
func resolveOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:  30 * time.Second,
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ResolvedCount)},
	}
}

// dex:group group-id:resolve group-label:"Record outcome"
// dex:explanation text:"Record the department's outcome and finish time, then release the lane or end the round."
type recordOutcome struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordOutcome) GetStepOptions() *dex.StepOptions { return resolveOptions() }

func (recordOutcome) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	outcome, err := resolve(ctx, work)
	if err != nil {
		return nil, err
	}
	switch outcome {
	case nextReport:
		return dex.GoTo(publishReport{}, nil), nil
	case nextLane:
		return dex.GoTo(awaitApproved{}, nil), nil
	default:
		return dex.DeadEnd(), nil
	}
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Record the adjustment as failed after a stage ran out of attempts."
type recordStageFailure struct {
	dex.StepDefaultsNoWaitFor[Work]
}

func (recordStageFailure) GetStepOptions() *dex.StepOptions { return resolveOptions() }

func (recordStageFailure) Execute(ctx dex.Context, work Work) (*dex.StepDecision, error) {
	detail := "unknown error"
	if failure := ctx.RecoveryError(); failure != nil {
		detail = failure.Detail
	}
	work.Outcome = OutcomeFailed
	work.Reason = fmt.Sprintf("%s failed after 2 attempts: %s", work.Stage, detail)
	outcome, err := resolve(ctx, work)
	if err != nil {
		return nil, err
	}
	switch outcome {
	case nextReport:
		return dex.GoTo(publishReport{}, nil), nil
	case nextLane:
		return dex.GoTo(awaitApproved{}, nil), nil
	default:
		return dex.DeadEnd(), nil
	}
}

type next int

const (
	nextEnd next = iota
	nextLane
	nextReport
)

// resolve records the outcome and decides what follows. It runs under the
// ResolvedCount lock, so exactly one caller sees the count reach the total.
func resolve(ctx dex.Context, work Work) (next, error) {
	outcome := DepartmentOutcome{
		Department: work.Adjustment.Department,
		Outcome:    work.Outcome,
		Reason:     work.Reason,
	}
	if work.StartedAt != nil { // applying began, so it has a finish time
		finished := time.Now().UTC()
		outcome.StartedAt, outcome.FinishedAt = work.StartedAt, &finished
	}
	if err := Outcomes.Set(ctx, outcome.Department, outcome); err != nil {
		return nextEnd, err
	}
	resolved, err := optionalInt(ResolvedCount.Get(ctx))
	if err != nil {
		return nextEnd, err
	}
	resolved++
	if err := ResolvedCount.Set(ctx, resolved); err != nil {
		return nextEnd, err
	}
	total, err := DepartmentTotal.Get(ctx)
	if err != nil {
		return nextEnd, err
	}
	switch {
	case resolved >= total:
		return nextReport, nil
	case work.StartedAt != nil: // this adjustment held the lane: free it
		return nextLane, nil
	default: // rejected at the check: never held the lane
		return nextEnd, nil
	}
}

func optionalInt(v int64, err error) (int64, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return 0, nil
	}
	return v, err
}

// --- report --------------------------------------------------------------

// dex:group group-id:report group-label:"Report"
// dex:explanation text:"Build the finance report of every department's outcome and end the round."
type publishReport struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (publishReport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:     30 * time.Second,
		ExecuteLoadAttributeMaps: []dex.AttributeDef{Outcomes},
	}
}

func (publishReport) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	report, err := buildReport(ctx)
	if err != nil {
		return nil, err
	}
	if err := RoundReportText.Set(ctx, report.Text); err != nil {
		return nil, err
	}
	if err := RoundStatus.Set(ctx, StatusComplete); err != nil {
		return nil, err
	}
	// ForceComplete also cancels the idle lane Step that waits for more work.
	return dex.ForceComplete(report), nil
}

func buildReport(ctx dex.Context) (RoundReport, error) {
	roundID, err := RoundID.Get(ctx)
	if err != nil {
		return RoundReport{}, err
	}
	keys := Outcomes.AllInstanceKeys(ctx)
	sort.Strings(keys)
	rows := make([]DepartmentOutcome, 0, len(keys))
	for _, key := range keys {
		row, err := Outcomes.Get(ctx, key)
		if err != nil {
			return RoundReport{}, err
		}
		rows = append(rows, row)
	}
	return RoundReport{RoundID: roundID, Outcomes: rows, Text: formatReport(roundID, rows)}, nil
}

func formatReport(roundID string, rows []DepartmentOutcome) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Budget revision round %s\n", roundID)
	fmt.Fprintf(&b, "%-16s %-10s %-22s %-22s %s\n", "Department", "Outcome", "Applying started", "Applying finished", "Detail")
	stamp := func(t *time.Time) string {
		if t == nil {
			return "-"
		}
		return t.Format("2006-01-02 15:04:05Z")
	}
	for _, r := range rows {
		detail := r.Reason
		if detail == "" {
			detail = "-"
		}
		fmt.Fprintf(&b, "%-16s %-10s %-22s %-22s %s\n", r.Department, r.Outcome, stamp(r.StartedAt), stamp(r.FinishedAt), detail)
	}
	return b.String()
}

// --- views and reads -----------------------------------------------------

func (*BudgetRevisionRoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
// dex:field attribute-key:round-report value-type:string editable:false description:"Outcome report per department"
func (*BudgetRevisionRoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, statusErr := RoundStatus.Get(ctx)
	report, reportErr := RoundReportText.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	var statusValue, reportValue any
	if statusErr == nil {
		statusValue = status
	} else if !errors.As(statusErr, &notFound) {
		return nil, statusErr
	}
	if reportErr == nil {
		reportValue = report
	} else if !errors.As(reportErr, &notFound) {
		return nil, reportErr
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"round-status": statusValue,
		"round-report": reportValue,
	}}, nil
}

// GetRoundOutcomes returns the outcomes recorded so far (read-only).
func (*BudgetRevisionRoundFlow) GetRoundOutcomes(ctx dex.Context, _ dex.None) (*dex.RPCResult[[]DepartmentOutcome], error) {
	keys := Outcomes.AllInstanceKeys(ctx)
	sort.Strings(keys)
	rows := make([]DepartmentOutcome, 0, len(keys))
	for _, key := range keys {
		row, err := Outcomes.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		rows = append(rows, row)
	}
	return &dex.RPCResult[[]DepartmentOutcome]{Output: rows}, nil
}
