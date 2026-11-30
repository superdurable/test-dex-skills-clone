// Package budget implements the quarterly revision round on the shared
// regional budget balance as one Dex Flow.
//
// Shape: one Flow per round. Each department's adjustment is a parallel branch
// (check -> take the token -> open draft -> compute -> save). The branches
// check concurrently; the section from "open draft" to "save" is a critical
// section guarded by a single token Channel message, so only one adjustment
// is ever between open and save. Every exit from the section returns the
// token and records the department outcome, so one failed or withdrawn
// adjustment never blocks the others. A final Step waits for every outcome
// and writes the report.
package budget

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Outcomes recorded per department.
const (
	OutcomeSaved     = "saved"
	OutcomeFailed    = "failed"
	OutcomeWithdrawn = "withdrawn"
)

// Round status values.
const (
	RoundRunning  = "running"
	RoundFinished = "finished"
)

// Stage names, used in failure reasons.
const (
	stageCheck   = "approval check"
	stageEnter   = "waiting for the budget"
	stageOpen    = "open draft"
	stageCompute = "compute"
	stageSave    = "save"
)

// maxAttempts is the number of attempts (including the first) per stage.
const maxAttempts = 2

// ErrAdjustmentObsolete is returned by SpreadsheetService.Compute when the
// service reports the adjustment as obsolete. It is not retried.
var ErrAdjustmentObsolete = errors.New("adjustment is obsolete")

// Adjustment is one department head's requested change. The Flags exist only
// for testing: the fake spreadsheet service reads them.
type Adjustment struct {
	Department  string `json:"department"`
	Amount      int64  `json:"amount"` // change to the balance, in cents
	Description string `json:"description,omitempty"`

	FailOpenDraft bool `json:"failOpenDraft,omitempty"`
	Obsolete      bool `json:"obsolete,omitempty"`
	FailSave      bool `json:"failSave,omitempty"`
}

// RoundInput starts a revision round.
type RoundInput struct {
	Adjustments []Adjustment `json:"adjustments"`
}

// Approval is the approval service's verdict.
type Approval struct {
	Approved bool   `json:"approved"`
	Reason   string `json:"reason,omitempty"`
}

// RevisedSheet is the computed revised figures.
type RevisedSheet struct {
	Balance int64 `json:"balance"`
}

// ApprovalService checks one adjustment. A check can take hours.
type ApprovalService interface {
	CheckAdjustment(ctx context.Context, adjustment Adjustment) (Approval, error)
}

// SpreadsheetService is the shared spreadsheet. Every call carries an
// idempotency key that is stable across retries of the same Step execution.
type SpreadsheetService interface {
	OpenDraft(ctx context.Context, idempotencyKey string, adjustment Adjustment) (draftID string, err error)
	// Compute is slow. It returns ErrAdjustmentObsolete for an obsolete adjustment.
	Compute(ctx context.Context, idempotencyKey string, draftID string, adjustment Adjustment) (RevisedSheet, error)
	Save(ctx context.Context, idempotencyKey string, draftID string, sheet RevisedSheet, adjustment Adjustment) error
}

// DepartmentOutcome is one line of the report. ApplyStartedAt and
// ApplyFinishedAt are RFC 3339 UTC; they are empty when the adjustment never
// started being applied (for example, its check did not pass).
type DepartmentOutcome struct {
	Index           int    `json:"index"`
	Department      string `json:"department"`
	Outcome         string `json:"outcome"`
	Reason          string `json:"reason,omitempty"`
	ApplyStartedAt  string `json:"applyStartedAt,omitempty"`
	ApplyFinishedAt string `json:"applyFinishedAt,omitempty"`
}

// RoundReport is the Flow's output.
type RoundReport struct {
	Outcomes []DepartmentOutcome `json:"outcomes"`
}

// work travels from Step to Step of one department's branch. Stage is the
// stage the receiving Step performs, so a failure route knows what failed.
type work struct {
	Index      int          `json:"index"`
	Adjustment Adjustment   `json:"adjustment"`
	Stage      string       `json:"stage"`
	StartedAt  string       `json:"startedAt,omitempty"`
	DraftID    string       `json:"draftId,omitempty"`
	Sheet      RevisedSheet `json:"sheet,omitempty"`
}

var (
	// RoundStatus is "running" until the report is written.
	RoundStatus = dex.DefineAttribute[string]("round-status")
	// RoundReportText is the report finance staff read.
	RoundReportText = dex.DefineAttribute[string]("round-report")

	// budgetToken holds exactly one message: whoever consumes it may be
	// between "open draft" and "save".
	budgetToken = dex.DefineChannel[string]("budget-token")
	// outcomes receives one message per department.
	outcomes = dex.DefineChannel[DepartmentOutcome]("department-outcomes")
)

// BudgetRevisionFlow is one quarterly revision round.
type BudgetRevisionFlow struct {
	dex.FlowDefaults
	approvals    ApprovalService
	spreadsheets SpreadsheetService
}

// NewBudgetRevisionFlow builds the Flow with its services.
func NewBudgetRevisionFlow(approvals ApprovalService, spreadsheets SpreadsheetService) *BudgetRevisionFlow {
	return &BudgetRevisionFlow{approvals: approvals, spreadsheets: spreadsheets}
}

func (flow *BudgetRevisionFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startRound{}),
		dex.DefineStep(checkApproval{approvals: flow.approvals}),
		dex.DefineStep(recordCheckFailure{}),
		dex.DefineStep(enterBudget{}),
		dex.DefineStep(openDraft{spreadsheets: flow.spreadsheets}),
		dex.DefineStep(computeRevision{spreadsheets: flow.spreadsheets}),
		dex.DefineStep(saveSheet{spreadsheets: flow.spreadsheets}),
		dex.DefineStep(withdrawAdjustment{}),
		dex.DefineStep(releaseAfterFailure{}),
		dex.DefineStep(writeReport{}),
	}
}

func (*BudgetRevisionFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundStatus, RoundReportText},
		Channels:   []dex.ChannelDef{budgetToken, outcomes},
	}
}

func (flow *BudgetRevisionFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
func (*BudgetRevisionFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := optionalString(ctx, RoundStatus)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"round-status": status}}, nil
}

// dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
// dex:field attribute-key:round-report value-type:string editable:false description:"Report: outcome and apply times per department"
func (*BudgetRevisionFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := optionalString(ctx, RoundStatus)
	if err != nil {
		return nil, err
	}
	report, err := optionalString(ctx, RoundReportText)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"round-status": status,
		"round-report": report,
	}}, nil
}

func optionalString(ctx dex.Context, attribute dex.Attribute[string]) (any, error) {
	value, err := attribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return value, nil
}

// ---- Steps ----------------------------------------------------------------

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Create the single budget token and start every department's adjustment in parallel, plus the step that collects the outcomes."
type startRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (startRound) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	if err := RoundStatus.Set(ctx, RoundRunning); err != nil {
		return nil, err
	}
	if len(input.Adjustments) == 0 {
		if err := RoundStatus.Set(ctx, RoundFinished); err != nil {
			return nil, err
		}
		if err := RoundReportText.Set(ctx, formatReport(nil)); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(RoundReport{Outcomes: []DepartmentOutcome{}}), nil
	}
	// Exactly one token, published before any branch can wait for it.
	if err := budgetToken.Publish(ctx, "budget"); err != nil {
		return nil, err
	}
	movements := make([]dex.StepMovement, 0, len(input.Adjustments)+1)
	for index, adjustment := range input.Adjustments {
		movements = append(movements, dex.MovementOf(checkApproval{}, work{
			Index: index, Adjustment: adjustment, Stage: stageCheck,
		}))
	}
	movements = append(movements, dex.MovementOf(writeReport{}, len(input.Adjustments)))
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:check group-label:"Approval check"
// dex:explanation text:"Ask the department's approval service whether the adjustment may be applied."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[work]
	approvals ApprovalService
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 12 * time.Hour, // a check can take hours
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry:         stageRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordCheckFailure{}, nil),
	}
}

func (step checkApproval) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	approval, err := callWithHeartbeat(ctx, func(callCtx context.Context) (Approval, error) {
		return step.approvals.CheckAdjustment(callCtx, item.Adjustment)
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if !approval.Approved {
		reason := "not approved by the approval service"
		if approval.Reason != "" {
			reason += ": " + approval.Reason
		}
		// Nothing was applied and the token was never taken.
		if err := outcomes.Publish(ctx, DepartmentOutcome{
			Index: item.Index, Department: item.Adjustment.Department,
			Outcome: OutcomeFailed, Reason: reason,
		}); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	item.Stage = stageEnter
	return dex.GoTo(enterBudget{}, item), nil
}

// dex:group group-id:check group-label:"Approval check"
// dex:explanation text:"Record that the approval check could not be completed; no token was held."
type recordCheckFailure struct {
	dex.StepDefaultsNoWaitFor[work]
}

func (recordCheckFailure) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	if err := outcomes.Publish(ctx, DepartmentOutcome{
		Index: item.Index, Department: item.Adjustment.Department,
		Outcome: OutcomeFailed, Reason: failureReason(ctx, stageCheck),
	}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Take the single budget token so only one adjustment is applied at a time; it does no protected work."
type enterBudget struct {
	dex.StepDefaults
}

func (enterBudget) WaitFor(_ dex.Context, _ work) (*dex.Wait, error) {
	return dex.Until(budgetToken.ForOne()), nil
}

func (enterBudget) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteFailure: dex.ProceedToOnExecuteFailure(releaseAfterFailure{}, nil),
	}
}

func (enterBudget) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	// Applying starts now; this is the Server's time for this Step, not a
	// wall-clock read.
	item.StartedAt = formatTime(ctx.FirstAttemptAt())
	item.Stage = stageOpen
	return dex.GoTo(openDraft{}, item), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[work]
	spreadsheets SpreadsheetService
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry:         stageRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(releaseAfterFailure{}, nil),
	}
}

func (step openDraft) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	key := ctx.FlowID() + "/" + ctx.StepExecutionID()
	draftID, err := callWithHeartbeat(ctx, func(callCtx context.Context) (string, error) {
		return step.spreadsheets.OpenDraft(callCtx, key, item.Adjustment)
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	item.DraftID = draftID
	item.Stage = stageCompute
	return dex.GoTo(computeRevision{}, item), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Compute the revised figures; if the service reports the adjustment obsolete, withdraw it."
type computeRevision struct {
	dex.StepDefaultsNoWaitFor[work]
	spreadsheets SpreadsheetService
}

func (computeRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Minute, // a slow call, minutes
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry:         stageRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(releaseAfterFailure{}, nil),
	}
}

func (step computeRevision) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	key := ctx.FlowID() + "/" + ctx.StepExecutionID()
	sheet, err := callWithHeartbeat(ctx, func(callCtx context.Context) (RevisedSheet, error) {
		return step.spreadsheets.Compute(callCtx, key, item.DraftID, item.Adjustment)
	})
	if errors.Is(err, ErrAdjustmentObsolete) {
		return dex.GoTo(withdrawAdjustment{}, item), nil
	}
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	item.Sheet = sheet
	item.Stage = stageSave
	return dex.GoTo(saveSheet{}, item), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Save the revised sheet, record the saved outcome, and hand the budget token back."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[work]
	spreadsheets SpreadsheetService
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry:         stageRetry(),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(releaseAfterFailure{}, nil),
	}
}

func (step saveSheet) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	key := ctx.FlowID() + "/" + ctx.StepExecutionID()
	_, err := callWithHeartbeat(ctx, func(callCtx context.Context) (struct{}, error) {
		return struct{}{}, step.spreadsheets.Save(callCtx, key, item.DraftID, item.Sheet, item.Adjustment)
	})
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := finishApplying(ctx, item, OutcomeSaved, ""); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Record the adjustment as withdrawn because it is obsolete, save nothing, and hand the budget token back."
type withdrawAdjustment struct {
	dex.StepDefaultsNoWaitFor[work]
}

func (withdrawAdjustment) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	if err := finishApplying(ctx, item, OutcomeWithdrawn, "the spreadsheet service reported the adjustment obsolete"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:apply group-label:"Apply adjustment"
// dex:explanation text:"Record the adjustment as failed after its stage ran out of attempts and hand the budget token back."
type releaseAfterFailure struct {
	dex.StepDefaultsNoWaitFor[work]
}

func (releaseAfterFailure) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	if err := finishApplying(ctx, item, OutcomeFailed, failureReason(ctx, item.Stage)); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// finishApplying records the outcome and returns the token in one commit, so a
// retry can neither lose nor duplicate either.
func finishApplying(ctx dex.Context, item work, outcome, reason string) error {
	if err := outcomes.Publish(ctx, DepartmentOutcome{
		Index:           item.Index,
		Department:      item.Adjustment.Department,
		Outcome:         outcome,
		Reason:          reason,
		ApplyStartedAt:  item.StartedAt,
		ApplyFinishedAt: formatTime(ctx.FirstAttemptAt()),
	}); err != nil {
		return err
	}
	if err := budgetToken.Publish(ctx, "budget"); err != nil {
		return err
	}
	return nil
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Wait until every department has an outcome, then write the report."
type writeReport struct {
	dex.StepDefaults
}

func (writeReport) WaitFor(_ dex.Context, count int) (*dex.Wait, error) {
	return dex.Until(outcomes.ForN(count)), nil
}

func (writeReport) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	results, err := outcomes.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	sort.Slice(results, func(i, j int) bool { return results[i].Index < results[j].Index })
	if err := RoundReportText.Set(ctx, formatReport(results)); err != nil {
		return nil, err
	}
	if err := RoundStatus.Set(ctx, RoundFinished); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(RoundReport{Outcomes: results}), nil
}

// ---- helpers --------------------------------------------------------------

func stageRetry() *dex.RetryPolicy {
	return &dex.RetryPolicy{
		InitialInterval:    time.Second,
		BackoffCoefficient: 2,
		MaximumAttempts:    maxAttempts,
	}
}

func formatTime(t time.Time) string { return t.UTC().Format(time.RFC3339) }

func failureReason(ctx dex.Context, stage string) string {
	reason := stage + " failed after " + fmt.Sprint(maxAttempts) + " attempts"
	if failure := ctx.RecoveryError(); failure != nil {
		switch {
		case failure.IsMethodTimeout() || failure.IsHeartbeatTimeout():
			reason += " (timed out)"
		case failure.Detail != "":
			reason += ": " + firstLine(failure.Detail)
		}
	}
	return reason
}

func firstLine(text string) string {
	line, _, _ := strings.Cut(text, "\n")
	return line
}

// callWithHeartbeat runs a slow service call and keeps the attempt alive.
func callWithHeartbeat[T any](ctx dex.Context, call func(context.Context) (T, error)) (T, error) {
	type result struct {
		value T
		err   error
	}
	done := make(chan result, 1)
	go func() {
		value, err := call(ctx)
		done <- result{value, err}
	}()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case r := <-done:
			return r.value, r.err
		case <-ticker.C:
			if err := ctx.RecordHeartbeat(nil); err != nil {
				var zero T
				return zero, err
			}
		case <-ctx.Done():
			var zero T
			return zero, ctx.Err()
		}
	}
}

// formatReport renders the report finance staff read.
func formatReport(results []DepartmentOutcome) string {
	var b strings.Builder
	b.WriteString("Budget revision round report\n")
	if len(results) == 0 {
		b.WriteString("(no adjustments)\n")
		return b.String()
	}
	counts := map[string]int{}
	for _, r := range results {
		counts[r.Outcome]++
	}
	fmt.Fprintf(&b, "%d saved, %d failed, %d withdrawn\n\n", counts[OutcomeSaved], counts[OutcomeFailed], counts[OutcomeWithdrawn])
	for _, r := range results {
		started, finished := r.ApplyStartedAt, r.ApplyFinishedAt
		if started == "" {
			started = "never started"
		}
		if finished == "" {
			finished = "-"
		}
		fmt.Fprintf(&b, "%s: %s\n  started applying: %s\n  finished applying: %s\n", r.Department, strings.ToUpper(r.Outcome), started, finished)
		if r.Reason != "" {
			fmt.Fprintf(&b, "  reason: %s\n", r.Reason)
		}
	}
	return b.String()
}
