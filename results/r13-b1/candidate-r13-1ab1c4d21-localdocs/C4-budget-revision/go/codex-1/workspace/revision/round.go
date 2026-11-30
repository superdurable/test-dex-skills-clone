package revision

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	TaskQueue      = "regional-budget-revisions"
	MaxDepartments = 254
)

type Adjustment struct {
	Department string   `json:"department"`
	AmountUSD  *float64 `json:"amount_usd"`
}

type RoundInput struct {
	Adjustments []Adjustment `json:"adjustments"`
}

func (in RoundInput) Validate() error {
	if in.Adjustments == nil {
		return errors.New("adjustments must be a JSON array")
	}
	if len(in.Adjustments) > MaxDepartments {
		return fmt.Errorf("a round supports up to %d departments", MaxDepartments)
	}
	seen := make(map[string]bool, len(in.Adjustments))
	for _, a := range in.Adjustments {
		if strings.TrimSpace(a.Department) == "" {
			return errors.New("department is required")
		}
		if seen[a.Department] {
			return fmt.Errorf("department %q appears more than once", a.Department)
		}
		seen[a.Department] = true
		if a.AmountUSD == nil || math.IsNaN(*a.AmountUSD) || math.IsInf(*a.AmountUSD, 0) {
			return fmt.Errorf("amount_usd must be a finite number for %q", a.Department)
		}
	}
	return nil
}

type DepartmentOutcome struct {
	Department string     `json:"department"`
	Outcome    string     `json:"outcome"`
	StartedAt  *time.Time `json:"started_at"`
	FinishedAt *time.Time `json:"finished_at"`
	Stage      string     `json:"stage,omitempty"`
	Detail     string     `json:"detail,omitempty"`
}

type Report struct {
	Departments []DepartmentOutcome `json:"departments"`
	Remaining   int                 `json:"remaining"`
}

type departmentJob struct {
	Index      int        `json:"index"`
	Adjustment Adjustment `json:"adjustment"`
}

type approvalResult struct {
	Job    departmentJob `json:"job"`
	Failed bool          `json:"failed"`
	Detail string        `json:"detail,omitempty"`
}

var (
	RoundReport = dex.DefineAttribute[Report]("round-report")
	approvals   = dex.DefineChannel[approvalResult]("approval-results")
)

type RoundFlow struct {
	dex.FlowDefaults
	Services *Services
}

func (f *RoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startRound{}),
		dex.DefineStep(checkApproval{services: f.Services}),
		dex.DefineStep(recordApprovalFailure{}),
		dex.DefineStep(nextAdjustment{}),
		dex.DefineStep(openDraft{services: f.Services}),
		dex.DefineStep(computeFigures{services: f.Services}),
		dex.DefineStep(saveSheet{services: f.Services}),
		dex.DefineStep(recordApplyFailure{}),
	}
}

func (*RoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundReport},
		Channels:   []dex.ChannelDef{approvals},
	}
}

func (f *RoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*RoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:round-report value-type:json editable:false description:"Department outcomes and application times"
func (*RoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"round-report": report}}, nil
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Start an approval check for every department and one consumer for the shared spreadsheet."
type startRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (startRound) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	if err := input.Validate(); err != nil {
		return dex.ForceFail(err.Error()), nil
	}
	report := Report{
		Departments: make([]DepartmentOutcome, len(input.Adjustments)),
		Remaining:   len(input.Adjustments),
	}
	for i, adjustment := range input.Adjustments {
		report.Departments[i] = DepartmentOutcome{Department: adjustment.Department, Outcome: "pending"}
	}
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	if report.Remaining == 0 {
		return dex.GracefulComplete(report), nil
	}

	movements := make([]dex.StepMovement, 0, len(input.Adjustments)+1)
	for i, adjustment := range input.Adjustments {
		movements = append(movements, dex.MovementOf(checkApproval{}, departmentJob{Index: i, Adjustment: adjustment}))
	}
	movements = append(movements, dex.MovementOf(nextAdjustment{}, dex.None(nil)))
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Check one department adjustment and publish the result when it passes."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
	services *Services
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: approvalLimit + 30*time.Second,
		HeartbeatTimeout:     approvalLimit + 30*time.Second,
		ExecuteRetry:         stageRetry(approvalLimit),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApprovalFailure{}, nil),
	}
}

func (step checkApproval) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	const path = "/approvals/checks"
	reply, status, err := step.services.post(ctx, approvalLimit, path, job.Adjustment)
	if err != nil {
		return nil, err
	}
	if err := requireResponse(path, job.Adjustment.Department, reply, status, reply.Result == "passed"); err != nil {
		return nil, err
	}
	if err := approvals.Publish(ctx, approvalResult{Job: job}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:approval group-label:"Department approvals"
// dex:explanation text:"Publish a failed approval after both attempts have failed."
type recordApprovalFailure struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
}

func (recordApprovalFailure) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	if err := approvals.Publish(ctx, approvalResult{Job: job, Failed: true, Detail: recoveryDetail(ctx)}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Take the next approval result and start applying an approved adjustment."
type nextAdjustment struct{ dex.StepDefaults }

func (nextAdjustment) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(approvals.ForOne()), nil
}

func (nextAdjustment) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	results, err := approvals.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	result := results[0]
	if result.Failed {
		report, err := finishDepartment(ctx, result.Job.Index, "failed", "approval", result.Detail)
		if err != nil {
			return nil, err
		}
		if report.Remaining == 0 {
			return dex.GracefulComplete(report), nil
		}
		return dex.GoTo(nextAdjustment{}, dex.None(nil)), nil
	}

	report, err := RoundReport.Get(ctx)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	outcome := &report.Departments[result.Job.Index]
	outcome.StartedAt = &now
	outcome.Outcome = "applying"
	outcome.Stage = "open"
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	return dex.GoTo(openDraft{}, result.Job), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Open a revision draft on the latest saved regional budget."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
	services *Services
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: shortLimit + 30*time.Second,
		ExecuteRetry:         stageRetry(shortLimit),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailure{}, nil),
	}
}

func (step openDraft) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	const path = "/spreadsheet/revision-drafts"
	reply, status, err := step.services.post(ctx, shortLimit, path, job.Adjustment)
	if err != nil {
		return nil, err
	}
	if err := requireResponse(path, job.Adjustment.Department, reply, status, reply.DraftNumber != ""); err != nil {
		return nil, err
	}
	if err := setStage(ctx, job.Index, "compute"); err != nil {
		return nil, err
	}
	return dex.GoTo(computeFigures{}, job), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Compute the revised figures or withdraw the adjustment when the service reports it obsolete."
type computeFigures struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
	services *Services
}

func (computeFigures) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: computeLimit + 30*time.Second,
		HeartbeatTimeout:     computeLimit + 30*time.Second,
		ExecuteRetry:         stageRetry(computeLimit),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailure{}, nil),
	}
}

func (step computeFigures) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	const path = "/spreadsheet/revision-drafts/compute"
	department := job.Adjustment.Department
	reply, status, err := step.services.post(ctx, computeLimit, path, departmentRequest{Department: department})
	if err != nil {
		return nil, err
	}
	if status == http.StatusConflict && reply.Outcome == "obsolete" {
		report, err := finishDepartment(ctx, job.Index, "withdrawn", "compute", reply.Error)
		if err != nil {
			return nil, err
		}
		if report.Remaining == 0 {
			return dex.GracefulComplete(report), nil
		}
		return dex.GoTo(nextAdjustment{}, dex.None(nil)), nil
	}
	if err := requireResponse(path, department, reply, status, reply.Status == "computed"); err != nil {
		return nil, err
	}
	if err := setStage(ctx, job.Index, "save"); err != nil {
		return nil, err
	}
	return dex.GoTo(saveSheet{}, job), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Save the computed draft before the consumer can take another adjustment."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
	services *Services
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: shortLimit + 30*time.Second,
		ExecuteRetry:         stageRetry(shortLimit),
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordApplyFailure{}, nil),
	}
}

func (step saveSheet) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	const path = "/spreadsheet/revision-drafts/save"
	department := job.Adjustment.Department
	reply, status, err := step.services.post(ctx, shortLimit, path, departmentRequest{Department: department})
	if err != nil {
		return nil, err
	}
	if err := requireResponse(path, department, reply, status, reply.Status == "saved"); err != nil {
		return nil, err
	}
	report, err := finishDepartment(ctx, job.Index, "saved", "", "")
	if err != nil {
		return nil, err
	}
	if report.Remaining == 0 {
		return dex.GracefulComplete(report), nil
	}
	return dex.GoTo(nextAdjustment{}, dex.None(nil)), nil
}

// dex:group group-id:spreadsheet group-label:"Apply adjustments"
// dex:explanation text:"Record the failed stage and release the spreadsheet consumer for the next department."
type recordApplyFailure struct {
	dex.StepDefaultsNoWaitFor[departmentJob]
}

func (recordApplyFailure) Execute(ctx dex.Context, job departmentJob) (*dex.StepDecision, error) {
	report, err := finishDepartment(ctx, job.Index, "failed", "", recoveryDetail(ctx))
	if err != nil {
		return nil, err
	}
	if report.Remaining == 0 {
		return dex.GracefulComplete(report), nil
	}
	return dex.GoTo(nextAdjustment{}, dex.None(nil)), nil
}

func stageRetry(limit time.Duration) *dex.RetryPolicy {
	return &dex.RetryPolicy{MaximumAttempts: 2, TotalDuration: 2*limit + 2*time.Minute}
}

func recoveryDetail(ctx dex.Context) string {
	if failure := ctx.RecoveryError(); failure != nil {
		return failure.Detail
	}
	return "stage did not complete"
}

func setStage(ctx dex.Context, index int, stage string) error {
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return err
	}
	report.Departments[index].Stage = stage
	return RoundReport.Set(ctx, report)
}

func finishDepartment(ctx dex.Context, index int, outcome, stage, detail string) (Report, error) {
	report, err := RoundReport.Get(ctx)
	if err != nil {
		return Report{}, err
	}
	department := &report.Departments[index]
	department.Outcome = outcome
	department.Detail = detail
	if outcome != "failed" || stage != "" {
		department.Stage = stage
	}
	if department.StartedAt != nil {
		now := time.Now().UTC()
		department.FinishedAt = &now
	}
	report.Remaining--
	return report, RoundReport.Set(ctx, report)
}
