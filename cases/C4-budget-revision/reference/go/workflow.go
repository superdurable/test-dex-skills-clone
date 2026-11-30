// Package budgetrevision checks every adjustment at once, then applies them one at a time.
package budgetrevision

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// RevisionRound is one quarter's list of department adjustments.
type RevisionRound struct {
	RoundID     string             `json:"roundId"`
	Adjustments []BudgetAdjustment `json:"adjustments"`
}

// AdjustmentTurn carries one adjustment through the one-at-a-time section.
type AdjustmentTurn struct {
	Adjustment      BudgetAdjustment `json:"adjustment"`
	StartedAtMillis int64            `json:"startedAtMillis"`
}

// AdjustmentRecord says how one adjustment ended and when it was applied.
type AdjustmentRecord struct {
	Department       string `json:"department"`
	Outcome          string `json:"outcome"`
	StartedAtMillis  int64  `json:"startedAtMillis"`
	FinishedAtMillis int64  `json:"finishedAtMillis"`
}

// RevisionReport is the round's output.
type RevisionReport struct {
	Adjustments []AdjustmentRecord `json:"adjustments"`
}

var (
	// BudgetToken holds one message: the turn to open, compute, and save.
	BudgetToken        = dex.DefineChannel[string]("budgetToken")
	AdjustmentFinished = dex.DefineChannel[AdjustmentRecord]("adjustmentFinished")
	stageRetry         = &dex.RetryPolicy{InitialInterval: time.Second, MaximumAttempts: 2}
)

// BudgetRevisionFlow runs one revision round.
type BudgetRevisionFlow struct {
	dex.FlowDefaults
	approvals FakeApprovalService
	sheets    FakeSpreadsheetService
}

// NewBudgetRevisionFlow returns the Flow over its approval and spreadsheet services.
func NewBudgetRevisionFlow(approvals FakeApprovalService, sheets FakeSpreadsheetService) *BudgetRevisionFlow {
	return &BudgetRevisionFlow{approvals: approvals, sheets: sheets}
}

func (flow *BudgetRevisionFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartRevisionRound{}),
		dex.DefineStep(CheckAdjustment{approvals: flow.approvals}),
		dex.DefineStep(RecordFailedCheck{}),
		dex.DefineStep(EnterBudgetRevision{}),
		dex.DefineStep(OpenRevisionDraft{sheets: flow.sheets}),
		dex.DefineStep(ComputeRevisedFigures{sheets: flow.sheets}),
		dex.DefineStep(SaveRevisedSheet{sheets: flow.sheets}),
		dex.DefineStep(ReleaseBudgetToken{}),
		dex.DefineStep(FinishRevisionRound{}),
	}
}

func (flow *BudgetRevisionFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*BudgetRevisionFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Channels: []dex.ChannelDef{BudgetToken, AdjustmentFinished},
	}
}

// GetDexSummary shows no fields; the round's report is its completion output.
func (*BudgetRevisionFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows no fields; the round's report is its completion output.
func (*BudgetRevisionFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Publish the single turn and start one check per department plus the report."
type StartRevisionRound struct {
	dex.StepDefaultsNoWaitFor[RevisionRound]
}

func (StartRevisionRound) Execute(ctx dex.Context, round RevisionRound) (*dex.StepDecision, error) {
	if err := BudgetToken.Publish(ctx, "budget"); err != nil {
		return nil, err
	}
	movements := make([]dex.StepMovement, 0, len(round.Adjustments)+1)
	for _, adjustment := range round.Adjustments {
		movements = append(movements, dex.MovementOf(CheckAdjustment{}, adjustment))
	}
	movements = append(movements, dex.MovementOf(FinishRevisionRound{}, len(round.Adjustments)))
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:check group-label:"Check"
// dex:explanation text:"Have the department's approval service check its adjustment."
type CheckAdjustment struct {
	dex.StepDefaultsNoWaitFor[BudgetAdjustment]
	approvals FakeApprovalService
}

func (CheckAdjustment) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:   stageRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(RecordFailedCheck{}, nil),
	}
}

func (step CheckAdjustment) Execute(_ dex.Context, adjustment BudgetAdjustment) (*dex.StepDecision, error) {
	if err := step.approvals.CheckAdjustment(adjustment); err != nil {
		return nil, err
	}
	return dex.GoTo(EnterBudgetRevision{}, AdjustmentTurn{Adjustment: adjustment}), nil
}

// dex:group group-id:check group-label:"Check"
// dex:explanation text:"Record an adjustment whose check failed; it never held the turn."
type RecordFailedCheck struct {
	dex.StepDefaultsNoWaitFor[BudgetAdjustment]
}

func (RecordFailedCheck) Execute(ctx dex.Context, adjustment BudgetAdjustment) (*dex.StepDecision, error) {
	now := time.Now().UnixMilli()
	record := AdjustmentRecord{
		Department:       adjustment.Department,
		Outcome:          "failed",
		StartedAtMillis:  now,
		FinishedAtMillis: now,
	}
	if err := AdjustmentFinished.Publish(ctx, record); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Wait for the turn; this handoff does no protected work."
type EnterBudgetRevision struct{ dex.StepDefaults }

func (EnterBudgetRevision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:   stageRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseBudgetToken{}, nil),
	}
}

func (EnterBudgetRevision) WaitFor(dex.Context, AdjustmentTurn) (*dex.Wait, error) {
	return dex.Until(BudgetToken.ForOne()), nil
}

func (EnterBudgetRevision) Execute(_ dex.Context, turn AdjustmentTurn) (*dex.StepDecision, error) {
	return dex.GoTo(OpenRevisionDraft{}, turn), nil
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Open a revision draft in the spreadsheet service."
type OpenRevisionDraft struct {
	dex.StepDefaultsNoWaitFor[AdjustmentTurn]
	sheets FakeSpreadsheetService
}

func (OpenRevisionDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:   stageRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseBudgetToken{}, nil),
	}
}

func (step OpenRevisionDraft) Execute(_ dex.Context, turn AdjustmentTurn) (*dex.StepDecision, error) {
	if turn.StartedAtMillis == 0 {
		turn.StartedAtMillis = time.Now().UnixMilli()
	}
	if _, err := step.sheets.OpenRevisionDraft(turn.Adjustment); err != nil {
		return nil, err
	}
	return dex.GoTo(ComputeRevisedFigures{}, turn), nil
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Compute the revised figures, or withdraw an obsolete adjustment and hand the turn on."
type ComputeRevisedFigures struct {
	dex.StepDefaultsNoWaitFor[AdjustmentTurn]
	sheets FakeSpreadsheetService
}

func (ComputeRevisedFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:   stageRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseBudgetToken{}, nil),
	}
}

func (step ComputeRevisedFigures) Execute(ctx dex.Context, turn AdjustmentTurn) (*dex.StepDecision, error) {
	if _, obsolete := step.sheets.ComputeRevisedFigures(turn.Adjustment); obsolete {
		if err := leaveBudgetRevision(ctx, turn, "withdrawn"); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(SaveRevisedSheet{}, turn), nil
}

// dex:group group-id:section group-label:"One at a time"
// dex:explanation text:"Save the revised sheet and hand the turn on."
type SaveRevisedSheet struct {
	dex.StepDefaultsNoWaitFor[AdjustmentTurn]
	sheets FakeSpreadsheetService
}

func (SaveRevisedSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:   stageRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseBudgetToken{}, nil),
	}
}

func (step SaveRevisedSheet) Execute(ctx dex.Context, turn AdjustmentTurn) (*dex.StepDecision, error) {
	if err := step.sheets.SaveRevisedSheet(turn.Adjustment); err != nil {
		return nil, err
	}
	if err := leaveBudgetRevision(ctx, turn, "saved"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:section-failure group-label:"Failed adjustment"
// dex:explanation text:"Record a failed adjustment and hand the turn on."
type ReleaseBudgetToken struct {
	dex.StepDefaultsNoWaitFor[AdjustmentTurn]
}

func (ReleaseBudgetToken) Execute(ctx dex.Context, turn AdjustmentTurn) (*dex.StepDecision, error) {
	if err := leaveBudgetRevision(ctx, turn, "failed"); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Wait for every adjustment's outcome and finish the round with the report."
type FinishRevisionRound struct{ dex.StepDefaults }

func (FinishRevisionRound) WaitFor(_ dex.Context, adjustmentCount int) (*dex.Wait, error) {
	return dex.Until(AdjustmentFinished.ForN(adjustmentCount)), nil
}

func (FinishRevisionRound) Execute(ctx dex.Context, _ int) (*dex.StepDecision, error) {
	records, err := AdjustmentFinished.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(RevisionReport{Adjustments: records}), nil
}

// leaveBudgetRevision records the outcome and publishes the turn back, in the same Execute.
func leaveBudgetRevision(ctx dex.Context, turn AdjustmentTurn, outcome string) error {
	finishedAtMillis := time.Now().UnixMilli()
	startedAtMillis := turn.StartedAtMillis
	if startedAtMillis == 0 {
		startedAtMillis = finishedAtMillis
	}
	record := AdjustmentRecord{
		Department:       turn.Adjustment.Department,
		Outcome:          outcome,
		StartedAtMillis:  startedAtMillis,
		FinishedAtMillis: finishedAtMillis,
	}
	if err := AdjustmentFinished.Publish(ctx, record); err != nil {
		return err
	}
	return BudgetToken.Publish(ctx, "budget")
}

var _ dex.Flow = (*BudgetRevisionFlow)(nil)
