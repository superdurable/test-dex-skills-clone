package revision

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	FlowID         = "regional-budget"
	MaxDepartments = 999 // Dex allows 1,000 active Steps, including the consumer.
)

type Adjustment struct {
	Department string   `json:"department"`
	AmountUSD  *float64 `json:"amount_usd"`
}

type Round struct {
	Label       string       `json:"label"`
	Adjustments []Adjustment `json:"adjustments"`
}

func (round Round) Validate() error {
	if strings.TrimSpace(round.Label) == "" {
		return fmt.Errorf("round label is required")
	}
	if round.Adjustments == nil {
		return fmt.Errorf("adjustments must be an array")
	}
	if len(round.Adjustments) > MaxDepartments {
		return fmt.Errorf("a round supports up to %d departments", MaxDepartments)
	}
	departments := make(map[string]bool, len(round.Adjustments))
	for _, adjustment := range round.Adjustments {
		department := strings.TrimSpace(adjustment.Department)
		if department == "" || department != adjustment.Department {
			return fmt.Errorf("department names must be nonempty with no leading or trailing whitespace")
		}
		if departments[department] {
			return fmt.Errorf("duplicate department %q", department)
		}
		if adjustment.AmountUSD == nil {
			return fmt.Errorf("amount_usd is required for %q", department)
		}
		departments[department] = true
	}
	return nil
}

type DepartmentOutcome struct {
	Department      string     `json:"department"`
	Outcome         string     `json:"outcome"`
	ApplyStartedAt  *time.Time `json:"apply_started_at"`
	ApplyFinishedAt *time.Time `json:"apply_finished_at"`
	FailedStage     string     `json:"failed_stage,omitempty"`
	Detail          string     `json:"detail,omitempty"`
}

type Report struct {
	Label       string              `json:"label"`
	Remaining   int                 `json:"remaining"`
	Departments []DepartmentOutcome `json:"departments"`
}

type work struct {
	Index      int        `json:"index"`
	Adjustment Adjustment `json:"adjustment"`
	Stage      string     `json:"stage"`
}

type approval struct {
	Work    work   `json:"work"`
	Failure string `json:"failure,omitempty"`
}

type outcome struct {
	Work       work      `json:"work"`
	Result     string    `json:"result"`
	FinishedAt time.Time `json:"finished_at"`
	Detail     string    `json:"detail,omitempty"`
}

var (
	RoundReport     = dex.DefineAttribute[Report]("round-report")
	approvalResults = dex.DefineChannel[approval]("approval-results")
)

type BudgetRevisionFlow struct {
	dex.FlowDefaults
	Services *Services
}

func (flow *BudgetRevisionFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartRound{}),
		dex.DefineStep(CheckApproval{services: flow.Services}),
		dex.DefineStep(NextAdjustment{}),
		dex.DefineStep(OpenDraft{services: flow.Services}),
		dex.DefineStep(ComputeFigures{services: flow.Services}),
		dex.DefineStep(SaveSheet{services: flow.Services}),
		dex.DefineStep(RecordFailure{}),
		dex.DefineStep(RecordOutcome{}),
	}
}

func (*BudgetRevisionFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundReport},
		Channels:   []dex.ChannelDef{approvalResults},
	}
}

func (flow *BudgetRevisionFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(flow.GetDexSummary, nil), dex.DefineRPC(flow.GetDexDisplay, nil)}
}

func (*BudgetRevisionFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:round-report value-type:json editable:false description:"Department outcomes and application times"
func (*BudgetRevisionFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"round-report": report}}, nil
}

// dex:group group-id:start group-label:"Start round"
// dex:explanation text:"Initialize the report and start all department approval checks."
type StartRound struct {
	dex.StepDefaultsNoWaitFor[Round]
}

func (StartRound) Execute(ctx dex.Context, round Round) (*dex.StepDecision, error) {
	if err := round.Validate(); err != nil {
		return dex.ForceFail(err.Error()), nil
	}
	report := Report{Label: round.Label, Remaining: len(round.Adjustments), Departments: make([]DepartmentOutcome, len(round.Adjustments))}
	for index, adjustment := range round.Adjustments {
		report.Departments[index] = DepartmentOutcome{Department: adjustment.Department, Outcome: "pending"}
	}
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	if len(round.Adjustments) == 0 {
		return dex.GracefulComplete(report), nil
	}

	movements := make([]dex.StepMovement, 0, len(round.Adjustments)+1)
	movements = append(movements, dex.MovementOf(NextAdjustment{}, nil))
	for index, adjustment := range round.Adjustments {
		item := work{Index: index, Adjustment: adjustment, Stage: "approval"}
		movements = append(movements, dex.MovementOf(CheckApproval{}, item))
	}
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:approval group-label:"Check approvals"
// dex:explanation text:"Check this department's adjustment and queue the result as soon as it arrives."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[work]
	services *Services
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: approvalCallTimeout + 15*time.Second,
		HeartbeatTimeout:     45 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 2, TotalDuration: 9 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

func (step CheckApproval) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	code, response, err := step.services.post(ctx, "/approvals/checks", item.Adjustment, approvalCallTimeout)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK || response.Department != item.Adjustment.Department || response.Result == "" {
		return nil, responseError(code, response)
	}
	result := approval{Work: item}
	if response.Result != "passed" {
		result.Failure = fmt.Sprintf("approval result: %s", response.Result)
	}
	if err := approvalResults.Publish(ctx, result); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:queue group-label:"Take next adjustment"
// dex:explanation text:"Take one ready approval result and admit its adjustment to the spreadsheet."
type NextAdjustment struct{ dex.StepDefaults }

func (NextAdjustment) WaitFor(dex.Context, dex.None) (*dex.Wait, error) {
	return dex.Until(approvalResults.ForOne()), nil
}

func (NextAdjustment) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	results, err := approvalResults.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	result := results[0]
	if result.Failure != "" {
		return dex.GoTo(RecordOutcome{}, outcome{Work: result.Work, Result: "failed", Detail: result.Failure}), nil
	}
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	row := &report.Departments[result.Work.Index]
	start := time.Now().UTC()
	row.ApplyStartedAt = &start
	row.Outcome = "applying"
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	item := result.Work
	item.Stage = "open draft"
	return dex.GoTo(OpenDraft{}, item), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Open a draft based on the current saved budget."
type OpenDraft struct {
	dex.StepDefaultsNoWaitFor[work]
	services *Services
}

func (OpenDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 2},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

func (step OpenDraft) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	code, response, err := step.services.post(ctx, "/spreadsheet/revision-drafts", item.Adjustment, shortCallTimeout)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK || response.Department != item.Adjustment.Department || response.DraftNumber == "" {
		return nil, responseError(code, response)
	}
	item.Stage = "compute"
	return dex.GoTo(ComputeFigures{}, item), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Compute the revised figures and withdraw an adjustment the service declares obsolete."
type ComputeFigures struct {
	dex.StepDefaultsNoWaitFor[work]
	services *Services
}

func (ComputeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: computeCallTimeout + 15*time.Second,
		HeartbeatTimeout:     45 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 2},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

func (step ComputeFigures) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	code, response, err := step.services.post(ctx, "/spreadsheet/revision-drafts/compute",
		departmentRequest{Department: item.Adjustment.Department}, computeCallTimeout)
	if err != nil {
		return nil, err
	}
	if code == http.StatusConflict && response.Outcome == "obsolete" {
		return dex.GoTo(RecordOutcome{}, outcome{Work: item, Result: "withdrawn", FinishedAt: time.Now().UTC(), Detail: response.Error}), nil
	}
	if code != http.StatusOK || response.Department != item.Adjustment.Department || response.Status != "computed" {
		return nil, responseError(code, response)
	}
	item.Stage = "save"
	return dex.GoTo(SaveSheet{}, item), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Save the computed draft as the next shared budget version."
type SaveSheet struct {
	dex.StepDefaultsNoWaitFor[work]
	services *Services
}

func (SaveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 2},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

func (step SaveSheet) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	code, response, err := step.services.post(ctx, "/spreadsheet/revision-drafts/save",
		departmentRequest{Department: item.Adjustment.Department}, shortCallTimeout)
	if err != nil {
		return nil, err
	}
	if code != http.StatusOK || response.Department != item.Adjustment.Department || response.Status != "saved" {
		return nil, responseError(code, response)
	}
	return dex.GoTo(RecordOutcome{}, outcome{Work: item, Result: "saved", FinishedAt: time.Now().UTC()}), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustment"
// dex:explanation text:"Record an exhausted service stage and allow the round to proceed."
type RecordFailure struct {
	dex.StepDefaultsNoWaitFor[work]
}

func (RecordFailure) Execute(ctx dex.Context, item work) (*dex.StepDecision, error) {
	detail := "service attempts exhausted"
	if failure := ctx.RecoveryError(); failure != nil && failure.Detail != "" {
		detail = failure.Detail
	}
	if item.Stage == "approval" {
		if err := approvalResults.Publish(ctx, approval{Work: item, Failure: detail}); err != nil {
			return nil, err
		}
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(RecordOutcome{}, outcome{Work: item, Result: "failed", FinishedAt: time.Now().UTC(), Detail: detail}), nil
}

// dex:group group-id:report group-label:"Record outcome"
// dex:explanation text:"Store the department outcome and complete the round once every department is terminal."
type RecordOutcome struct {
	dex.StepDefaultsNoWaitFor[outcome]
}

func (RecordOutcome) Execute(ctx dex.Context, result outcome) (*dex.StepDecision, error) {
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	row := &report.Departments[result.Work.Index]
	row.Outcome = result.Result
	row.Detail = result.Detail
	if !result.FinishedAt.IsZero() {
		row.ApplyFinishedAt = &result.FinishedAt
	}
	if result.Result == "failed" {
		row.FailedStage = result.Work.Stage
	}
	report.Remaining--
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	if report.Remaining == 0 {
		return dex.GracefulComplete(report), nil
	}
	return dex.GoTo(NextAdjustment{}, nil), nil
}
