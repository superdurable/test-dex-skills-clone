package budget

import (
	"fmt"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	SubmittedRound = dex.DefineAttribute[Round]("submitted-round")
	Progress       = dex.DefineAttributeMap[DepartmentState]("department-progress")
	FinalReport    = dex.DefineAttribute[Report]("final-report")
	approved       = dex.DefineChannel[DepartmentWork]("approved-adjustments")
	finished       = dex.DefineChannel[DepartmentWork]("finished-adjustments")
)

type RegionalBudgetRound struct {
	dex.FlowDefaults
	services *Services
}

func NewRegionalBudgetRound(services *Services) *RegionalBudgetRound {
	return &RegionalBudgetRound{services: services}
}

func (flow *RegionalBudgetRound) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(BeginRound{}),
		dex.DefineStep(CheckApproval{services: flow.services}),
		dex.DefineStep(RecordApprovalFailure{}),
		dex.DefineStep(TakeApprovedAdjustment{}),
		dex.DefineStep(OpenDraft{services: flow.services}),
		dex.DefineStep(ComputeFigures{services: flow.services}),
		dex.DefineStep(SaveSheet{services: flow.services}),
		dex.DefineStep(RecordSpreadsheetFailure{}),
		dex.DefineStep(PublishReport{}),
	}
}

func (*RegionalBudgetRound) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{SubmittedRound, Progress, FinalReport},
		Channels:   []dex.ChannelDef{approved, finished},
	}
}

func (flow *RegionalBudgetRound) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*RegionalBudgetRound) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*RegionalBudgetRound) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

type reportInput struct {
	Quarter string `json:"quarter"`
	Count   int    `json:"count"`
}

// dex:group group-id:round group-label:"Start round"
// dex:explanation text:"Start an independent approval check for every submitted adjustment."
type BeginRound struct {
	dex.StepDefaultsNoWaitFor[Round]
}

func (BeginRound) Execute(ctx dex.Context, input Round) (*dex.StepDecision, error) {
	if err := input.Validate(); err != nil {
		return dex.ForceFail(err.Error()), nil
	}
	if err := SubmittedRound.Set(ctx, input); err != nil {
		return nil, err
	}
	report := reportInput{Quarter: input.Quarter, Count: len(input.Adjustments)}
	if report.Count == 0 {
		return dex.GoTo(PublishReport{}, report), nil
	}

	movements := []dex.StepMovement{
		dex.MovementOf(TakeApprovedAdjustment{}, nil),
		dex.MovementOf(PublishReport{}, report),
	}
	for index, adjustment := range input.Adjustments {
		movements = append(movements, dex.MovementOf(CheckApproval{}, DepartmentWork{
			Index: index,
			State: PendingApproval(adjustment),
		}))
	}
	return dex.GoToMany(movements...), nil
}

func PendingApproval(adjustment Adjustment) DepartmentState {
	return DepartmentState{Adjustment: adjustment, Status: "checking_approval", Stage: stageApproval}
}

func workOptions(timeout time.Duration) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: timeout,
		HeartbeatTimeout:     timeout,
		ExecuteRetry: &dex.RetryPolicy{
			MaximumAttempts: 2,
			TotalDuration:   2*timeout + time.Minute,
		},
	}
}

// dex:group group-id:approval group-label:"Check approvals"
// dex:explanation text:"Check one department's adjustment and queue it as soon as approval passes."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
	services *Services
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	options := workOptions(approvalTimeout + time.Minute)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(RecordApprovalFailure{}, nil)
	return options
}

func (step CheckApproval) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	if err := step.services.check(ctx, work.State.Adjustment); err != nil {
		return nil, err
	}
	work.State.Status = "approved"
	if err := writeProgress(ctx, work); err != nil {
		return nil, err
	}
	if err := approved.Publish(ctx, work); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:approval group-label:"Check approvals"
// dex:explanation text:"Record an exhausted approval check as a failed department adjustment."
type RecordApprovalFailure struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
}

func (RecordApprovalFailure) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	if err := recordOutcome(ctx, work, "failed", failureReason(ctx)); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Take the next approved adjustment when the single spreadsheet consumer is free."
type TakeApprovedAdjustment struct{ dex.StepDefaults }

func (TakeApprovedAdjustment) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(approved.ForOne()), nil
}

func (TakeApprovedAdjustment) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	items, err := approved.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(items) != 1 {
		return nil, fmt.Errorf("expected one approved adjustment, got %d", len(items))
	}
	work := items[0]
	work.State.Status = "applying"
	work.State.Stage = stageOpen
	started := time.Now().UTC()
	work.State.StartedAt = &started
	if err := writeProgress(ctx, work); err != nil {
		return nil, err
	}
	return dex.GoTo(OpenDraft{}, work), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Open a revision draft from the current shared budget."
type OpenDraft struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
	services *Services
}

func (OpenDraft) GetStepOptions() *dex.StepOptions {
	options := workOptions(shortTimeout + 10*time.Second)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(RecordSpreadsheetFailure{}, nil)
	return options
}

func (step OpenDraft) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	if err := step.services.open(ctx, work.State.Adjustment); err != nil {
		return nil, err
	}
	work.State.Stage = stageCompute
	if err := writeProgress(ctx, work); err != nil {
		return nil, err
	}
	return dex.GoTo(ComputeFigures{}, work), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Compute the draft figures or withdraw an obsolete adjustment."
type ComputeFigures struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
	services *Services
}

func (ComputeFigures) GetStepOptions() *dex.StepOptions {
	options := workOptions(computeTimeout + 15*time.Second)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(RecordSpreadsheetFailure{}, nil)
	return options
}

func (step ComputeFigures) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	obsolete, err := step.services.compute(ctx, work.State.Department)
	if err != nil {
		return nil, err
	}
	if obsolete {
		if err := recordOutcome(ctx, work, "withdrawn", "spreadsheet reported the adjustment obsolete"); err != nil {
			return nil, err
		}
		return dex.GoTo(TakeApprovedAdjustment{}, nil), nil
	}
	work.State.Stage = stageSave
	if err := writeProgress(ctx, work); err != nil {
		return nil, err
	}
	return dex.GoTo(SaveSheet{}, work), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Save the computed draft before allowing another adjustment to start."
type SaveSheet struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
	services *Services
}

func (SaveSheet) GetStepOptions() *dex.StepOptions {
	options := workOptions(shortTimeout + 10*time.Second)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(RecordSpreadsheetFailure{}, nil)
	return options
}

func (step SaveSheet) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	if err := step.services.save(ctx, work.State.Department); err != nil {
		return nil, err
	}
	if err := recordOutcome(ctx, work, "saved", ""); err != nil {
		return nil, err
	}
	return dex.GoTo(TakeApprovedAdjustment{}, nil), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Record an exhausted spreadsheet operation and move on to the next approved adjustment."
type RecordSpreadsheetFailure struct {
	dex.StepDefaultsNoWaitFor[DepartmentWork]
}

func (RecordSpreadsheetFailure) Execute(ctx dex.Context, work DepartmentWork) (*dex.StepDecision, error) {
	if err := recordOutcome(ctx, work, "failed", failureReason(ctx)); err != nil {
		return nil, err
	}
	return dex.GoTo(TakeApprovedAdjustment{}, nil), nil
}

// dex:group group-id:report group-label:"Publish report"
// dex:explanation text:"Wait for all department outcomes and store the finance report."
type PublishReport struct{ dex.StepDefaults }

func (PublishReport) WaitFor(_ dex.Context, input reportInput) (*dex.Wait, error) {
	if input.Count == 0 {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(finished.ForN(input.Count)), nil
}

func (PublishReport) Execute(ctx dex.Context, input reportInput) (*dex.StepDecision, error) {
	report := Report{
		Quarter:     input.Quarter,
		CompletedAt: time.Now().UTC(),
		Departments: make([]DepartmentState, input.Count),
	}
	if input.Count > 0 {
		items, err := finished.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(items) != input.Count {
			return nil, fmt.Errorf("expected %d terminal adjustments, got %d", input.Count, len(items))
		}
		for _, work := range items {
			report.Departments[work.Index] = work.State
		}
	}
	if err := FinalReport.Set(ctx, report); err != nil {
		return nil, err
	}
	// Any remaining spreadsheet consumer can only be waiting for an empty queue.
	return dex.ForceComplete(nil), nil
}

func (work DepartmentWork) Instance() string {
	return strconv.Itoa(work.Index)
}

func writeProgress(ctx dex.Context, work DepartmentWork) error {
	return Progress.Set(ctx, work.Instance(), work.State)
}

func recordOutcome(ctx dex.Context, work DepartmentWork, status, reason string) error {
	now := time.Now().UTC()
	work.State.Status = status
	work.State.Reason = reason
	work.State.DecidedAt = &now
	if work.State.StartedAt != nil {
		work.State.FinishedAt = &now
	}
	if err := writeProgress(ctx, work); err != nil {
		return err
	}
	return finished.Publish(ctx, work)
}

func failureReason(ctx dex.Context) string {
	if failure := ctx.RecoveryError(); failure != nil && failure.Detail != "" {
		return failure.Detail
	}
	return "service step exhausted its attempts"
}
