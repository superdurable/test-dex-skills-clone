package revision

import (
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Outcome values. A department's adjustment ends in exactly one of them.
const (
	OutcomeSaved     = "saved"
	OutcomeFailed    = "failed"
	OutcomeWithdrawn = "withdrawn"

	RoundRunning  = "running"
	RoundFinished = "finished"
)

// Time budgets. Every one of these is a bound on a single attempt of an external call.
const (
	approvalCheckTimeout = 12 * time.Hour // "a check can take hours"
	openDraftTimeout     = 5 * time.Minute
	computeTimeout       = 30 * time.Minute // "a slow call that can take minutes"
	saveTimeout          = 5 * time.Minute
	retryBackoff         = 5 * time.Second
	attemptsPerStage     = 2 // "after 2 failed attempts at any stage ... recorded as failed"
)

// dex:indexed-attribute attribute-key:round-status index-key:keyword1 index-type:keyword value-type:string description:"Round status"
var RoundStatus = dex.DefineAttribute[string]("round-status",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))

var (
	// AdjustmentCount is the number of adjustments in the round.
	AdjustmentCount = dex.DefineAttribute[int64]("adjustment-count")
	// RoundReport is the finance-readable report. It is set when the round ends.
	RoundReport = dex.DefineAttribute[string]("round-report")
	// DepartmentOutcomes holds one finished outcome per adjustment, keyed by its position in the round.
	DepartmentOutcomes = dex.DefineAttributeMap[Outcome]("department-outcomes")
	// DraftTurn holds exactly one token. Whoever holds it is the only adjustment between opening a draft and saving it.
	DraftTurn = dex.DefineChannel[string]("draft-turn")
	// AdjustmentDone collects one outcome per adjustment so the round knows when everything is settled.
	AdjustmentDone = dex.DefineJoin[Outcome]("adjustment-done")
)

// RoundInput starts one revision round. The number of adjustments varies per round.
type RoundInput struct {
	RoundID     string       `json:"roundId"`
	Adjustments []Adjustment `json:"adjustments"`
}

// Outcome is one department's result and the time its adjustment was applied.
type Outcome struct {
	Index      int        `json:"index"`
	Department string     `json:"department"`
	Status     string     `json:"status"`
	Detail     string     `json:"detail,omitempty"`
	StartedAt  *time.Time `json:"startedAt,omitempty"`
	FinishedAt *time.Time `json:"finishedAt,omitempty"`
}

// RoundResult is the Flow's completion output.
type RoundResult struct {
	RoundID  string    `json:"roundId"`
	Outcomes []Outcome `json:"outcomes"`
	Report   string    `json:"report"`
}

// Branch identifies one adjustment inside the round.
type Branch struct {
	Index      int           `json:"index"`
	Round      dex.JoinRound `json:"round"`
	Adjustment Adjustment    `json:"adjustment"`
}

// Application carries one adjustment through the exclusive draft-to-save section.
// Stage names the stage the next Step performs, so a failure route can say what failed.
type Application struct {
	Branch    Branch    `json:"branch"`
	Stage     string    `json:"stage"`
	DraftID   string    `json:"draftId,omitempty"`
	Revised   string    `json:"revised,omitempty"`
	StartedAt time.Time `json:"startedAt,omitempty"`
}

// RoundProgress is the state read by the controller while the round runs.
type RoundProgress struct {
	Status   string    `json:"status"`
	Total    int64     `json:"total"`
	Finished int       `json:"finished"`
	Outcomes []Outcome `json:"outcomes"`
}

// Clock reports the time recorded in the report. It is an operational record, never a business decision.
type Clock func() time.Time

// RevisionRoundFlow is one quarterly revision round: one Flow run per round.
type RevisionRoundFlow struct {
	dex.FlowDefaults
	approvals ApprovalService
	sheet     SpreadsheetService
	now       Clock
}

func NewRevisionRoundFlow(approvals ApprovalService, sheet SpreadsheetService, now Clock) *RevisionRoundFlow {
	if now == nil {
		now = time.Now
	}
	return &RevisionRoundFlow{approvals: approvals, sheet: sheet, now: now}
}

func (flow *RevisionRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(OpenRound{}),
		dex.DefineStep(CheckApproval{approvals: flow.approvals}),
		dex.DefineStep(RecordApprovalFailure{now: flow.now}),
		dex.DefineStep(AwaitDraftTurn{now: flow.now}),
		dex.DefineStep(OpenDraft{sheet: flow.sheet, now: flow.now}),
		dex.DefineStep(ComputeRevision{sheet: flow.sheet, now: flow.now}),
		dex.DefineStep(SaveRevision{sheet: flow.sheet, now: flow.now}),
		dex.DefineStep(ReleaseAfterFailure{now: flow.now}),
		dex.DefineStep(CollectRoundReport{}),
	}
}

func (*RevisionRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundStatus, AdjustmentCount, RoundReport, DepartmentOutcomes},
		Channels:   []dex.ChannelDef{DraftTurn, AdjustmentDone},
	}
}

func (flow *RevisionRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetRoundProgress, &dex.RPCOptions{
			LoadAttributeMaps: []dex.AttributeDef{DepartmentOutcomes},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// ---- RPCs ----

// readAttribute reads an Attribute that may not be set yet.
func readAttribute[T any](ctx dex.Context, attribute dex.Attribute[T]) (T, bool, error) {
	value, err := attribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return value, false, nil
	}
	return value, err == nil, err
}

// GetRoundProgress is a read-only view of the round: status, and the outcomes finished so far.
func (*RevisionRoundFlow) GetRoundProgress(ctx dex.Context, _ dex.None) (*dex.RPCResult[RoundProgress], error) {
	progress := RoundProgress{Status: "not started"}
	status, isSet, err := readAttribute(ctx, RoundStatus)
	if err != nil {
		return nil, err
	}
	if isSet {
		progress.Status = status
	}
	total, isSet, err := readAttribute(ctx, AdjustmentCount)
	if err != nil {
		return nil, err
	}
	if isSet {
		progress.Total = total
	}
	for _, key := range DepartmentOutcomes.AllInstanceKeys(ctx) {
		outcome, err := DepartmentOutcomes.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		progress.Outcomes = append(progress.Outcomes, outcome)
	}
	sort.Slice(progress.Outcomes, func(i, j int) bool { return progress.Outcomes[i].Index < progress.Outcomes[j].Index })
	progress.Finished = len(progress.Outcomes)
	return &dex.RPCResult[RoundProgress]{Output: progress}, nil
}

func (*RevisionRoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:round-status value-type:string editable:false description:"Round status" ui-slot:status
// dex:field attribute-key:adjustment-count value-type:int64 editable:false description:"Number of adjustments"
// dex:field attribute-key:round-report value-type:string editable:false description:"Round report"
func (*RevisionRoundFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, statusIsSet, err := readAttribute(ctx, RoundStatus)
	if err != nil {
		return nil, err
	}
	count, countIsSet, err := readAttribute(ctx, AdjustmentCount)
	if err != nil {
		return nil, err
	}
	report, reportIsSet, err := readAttribute(ctx, RoundReport)
	if err != nil {
		return nil, err
	}
	var statusValue, countValue, reportValue any
	if statusIsSet {
		statusValue = status
	}
	if countIsSet {
		countValue = count
	}
	if reportIsSet {
		reportValue = report
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"round-status":     statusValue,
		"adjustment-count": countValue,
		"round-report":     reportValue,
	}}, nil
}

// ---- Report ----

func formatTime(moment *time.Time) string {
	if moment == nil {
		return "-"
	}
	return moment.UTC().Format("2006-01-02 15:04:05 UTC")
}

// BuildReport renders the finance-readable report: one line per department.
func BuildReport(roundID string, outcomes []Outcome) string {
	counts := map[string]int{}
	for _, outcome := range outcomes {
		counts[outcome.Status]++
	}
	var builder strings.Builder
	fmt.Fprintf(&builder, "Budget revision round %s: %d adjustments, %d saved, %d failed, %d withdrawn\n\n",
		roundID, len(outcomes), counts[OutcomeSaved], counts[OutcomeFailed], counts[OutcomeWithdrawn])
	table := tabwriter.NewWriter(&builder, 0, 0, 2, ' ', 0)
	fmt.Fprintln(table, "DEPARTMENT\tOUTCOME\tAPPLYING STARTED\tAPPLYING FINISHED\tDETAIL")
	for _, outcome := range outcomes {
		fmt.Fprintf(table, "%s\t%s\t%s\t%s\t%s\n", outcome.Department, outcome.Status,
			formatTime(outcome.StartedAt), formatTime(outcome.FinishedAt), outcome.Detail)
	}
	_ = table.Flush()
	return builder.String()
}

// ---- Step options ----

// stageOptions gives one stage its own retry. The heartbeat timeout equals the call timeout because the
// call is silent while it runs; the retry budget covers every attempt at nearly the full timeout plus backoff.
func stageOptions(callTimeout time.Duration, failure *dex.ExecuteFailure) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: callTimeout,
		HeartbeatTimeout:     callTimeout,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    retryBackoff,
			BackoffCoefficient: 2,
			MaximumAttempts:    attemptsPerStage,
			TotalDuration:      attemptsPerStage*callTimeout + time.Minute,
		},
		ExecuteFailure: failure,
	}
}

func idempotencyKey(ctx dex.Context) string {
	return ctx.FlowID() + "/" + ctx.StepExecutionID()
}

// recordOutcome stores a finished adjustment where progress reads can see it.
func recordOutcome(ctx dex.Context, outcome Outcome) error {
	return DepartmentOutcomes.Set(ctx, strconv.Itoa(outcome.Index), outcome)
}

// ---- Steps ----

// OpenRound validates the round, publishes the single draft token, and starts every department at once.
// dex:group group-id:start group-label:"Start the round"
// dex:explanation text:"Start the round and send every department's adjustment to its approval check at the same time."
type OpenRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (OpenRound) Execute(ctx dex.Context, input RoundInput) (*dex.StepDecision, error) {
	for index, adjustment := range input.Adjustments {
		if strings.TrimSpace(adjustment.Department) == "" {
			return dex.ForceFail(fmt.Sprintf("adjustment %d has no department", index)), nil
		}
	}
	if err := AdjustmentCount.Set(ctx, int64(len(input.Adjustments))); err != nil {
		return nil, err
	}
	if len(input.Adjustments) == 0 {
		report := BuildReport(input.RoundID, nil)
		if err := RoundReport.Set(ctx, report); err != nil {
			return nil, err
		}
		if err := RoundStatus.Set(ctx, RoundFinished); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(RoundResult{RoundID: input.RoundID, Report: report}), nil
	}
	if err := RoundStatus.Set(ctx, RoundRunning); err != nil {
		return nil, err
	}
	// Exactly one token, published before any department waits for it.
	if err := DraftTurn.Publish(ctx, "draft"); err != nil {
		return nil, err
	}
	branchBuilders := make([]func(dex.JoinRound) dex.StepMovement, 0, len(input.Adjustments))
	for index, adjustment := range input.Adjustments {
		branchBuilders = append(branchBuilders, func(round dex.JoinRound) dex.StepMovement {
			return dex.MovementOf(CheckApproval{}, Branch{Index: index, Round: round, Adjustment: adjustment})
		})
	}
	movements, err := AdjustmentDone.Fork(ctx, branchBuilders, func(round dex.JoinRound) dex.StepMovement {
		return dex.MovementOf(CollectRoundReport{}, CollectInput{RoundID: input.RoundID, Round: round})
	})
	if err != nil {
		return nil, err
	}
	return dex.GoToMany(movements...), nil
}

// CollectInput is the join Step's input.
type CollectInput struct {
	RoundID string        `json:"roundId"`
	Round   dex.JoinRound `json:"round"`
}

// CheckApproval waits for one department's approval check. Checks of all departments run at the same time.
// dex:group group-id:approval group-label:"Approval check"
// dex:explanation text:"Ask the approval service whether this department's adjustment may be applied."
type CheckApproval struct {
	dex.StepDefaultsNoWaitFor[Branch]
	approvals ApprovalService
}

func (CheckApproval) GetStepOptions() *dex.StepOptions {
	return stageOptions(approvalCheckTimeout, dex.ProceedToOnExecuteFailure(RecordApprovalFailure{}, nil))
}

func (step CheckApproval) Execute(ctx dex.Context, branch Branch) (*dex.StepDecision, error) {
	approved, err := step.approvals.CheckAdjustment(ctx, branch.Adjustment, idempotencyKey(ctx))
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if !approved {
		outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeFailed,
			Detail: "approval check did not pass; nothing applied"}
		if err := recordOutcome(ctx, outcome); err != nil {
			return nil, err
		}
		return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
	}
	return dex.GoTo(AwaitDraftTurn{}, Application{Branch: branch, Stage: "waiting for its turn"}), nil
}

// RecordApprovalFailure records an approval check that kept failing.
// dex:group group-id:approval group-label:"Approval check"
// dex:explanation text:"Record that the approval check could not be completed, so the adjustment is failed."
type RecordApprovalFailure struct {
	dex.StepDefaultsNoWaitFor[Branch]
	now Clock
}

func (step RecordApprovalFailure) Execute(ctx dex.Context, branch Branch) (*dex.StepDecision, error) {
	outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeFailed,
		Detail: "approval check failed after " + strconv.Itoa(attemptsPerStage) + " attempts: " + recoveryDetail(ctx)}
	if err := recordOutcome(ctx, outcome); err != nil {
		return nil, err
	}
	return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
}

func recoveryDetail(ctx dex.Context) string {
	if failure := ctx.RecoveryError(); failure != nil {
		return failure.Detail
	}
	return "unknown error"
}

// AwaitDraftTurn takes the only draft token. It is a pure handoff: no protected work happens here.
// Every path that leaves the section hands the token back.
// dex:group group-id:apply group-label:"Apply the adjustment"
// dex:explanation text:"Wait until no other adjustment is between opening a draft and saving it, then take the turn."
type AwaitDraftTurn struct {
	dex.StepDefaults
	now Clock
}

func (AwaitDraftTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		WaitForFailure: dex.ProceedOnWaitForFailure,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ReleaseAfterFailure{}, nil),
	}
}

func (AwaitDraftTurn) WaitFor(_ dex.Context, _ Application) (*dex.Wait, error) {
	return dex.Until(DraftTurn.ForOne()), nil
}

func (step AwaitDraftTurn) Execute(ctx dex.Context, application Application) (*dex.StepDecision, error) {
	if ctx.WaitForMethodFailed() {
		// The token was never taken, so there is none to return.
		branch := application.Branch
		outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeFailed,
			Detail: "could not wait for its turn: " + recoveryDetail(ctx)}
		if err := recordOutcome(ctx, outcome); err != nil {
			return nil, err
		}
		return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
	}
	// The adjustment starts being applied when it takes the turn.
	application.StartedAt = step.now().UTC()
	application.Stage = "opening the draft"
	return dex.GoTo(OpenDraft{}, application), nil
}

// OpenDraft opens a revision draft in the spreadsheet service. The applying time starts here.
// dex:group group-id:apply group-label:"Apply the adjustment"
// dex:explanation text:"Open a revision draft in the spreadsheet service from the budget as last saved."
type OpenDraft struct {
	dex.StepDefaultsNoWaitFor[Application]
	sheet SpreadsheetService
	now   Clock
}

func (OpenDraft) GetStepOptions() *dex.StepOptions {
	return stageOptions(openDraftTimeout, dex.ProceedToOnExecuteFailure(ReleaseAfterFailure{}, nil))
}

func (step OpenDraft) Execute(ctx dex.Context, application Application) (*dex.StepDecision, error) {
	draftID, err := step.sheet.OpenDraft(ctx, application.Branch.Adjustment, idempotencyKey(ctx))
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	application.DraftID = draftID
	application.Stage = "computing the revised figures"
	return dex.GoTo(ComputeRevision{}, application), nil
}

// ComputeRevision is the slow call. When the spreadsheet service calls the adjustment obsolete it is withdrawn.
// dex:group group-id:apply group-label:"Apply the adjustment"
// dex:explanation text:"Compute the revised figures in the draft, or withdraw the adjustment if it is obsolete."
type ComputeRevision struct {
	dex.StepDefaultsNoWaitFor[Application]
	sheet SpreadsheetService
	now   Clock
}

func (ComputeRevision) GetStepOptions() *dex.StepOptions {
	return stageOptions(computeTimeout, dex.ProceedToOnExecuteFailure(ReleaseAfterFailure{}, nil))
}

func (step ComputeRevision) Execute(ctx dex.Context, application Application) (*dex.StepDecision, error) {
	branch := application.Branch
	result, err := step.sheet.ComputeRevision(ctx, application.DraftID, branch.Adjustment, idempotencyKey(ctx))
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if result.IsObsolete {
		finishedAt := step.now().UTC()
		startedAt := application.StartedAt
		outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeWithdrawn,
			Detail:    "the spreadsheet service reported the adjustment obsolete; nothing saved",
			StartedAt: &startedAt, FinishedAt: &finishedAt}
		if err := recordOutcome(ctx, outcome); err != nil {
			return nil, err
		}
		if err := DraftTurn.Publish(ctx, "draft"); err != nil {
			return nil, err
		}
		return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
	}
	application.Revised = result.Revised
	application.Stage = "saving the revised sheet"
	return dex.GoTo(SaveRevision{}, application), nil
}

// SaveRevision saves the revised sheet and gives the turn to the next adjustment.
// dex:group group-id:apply group-label:"Apply the adjustment"
// dex:explanation text:"Save the revised sheet and release the turn so the next adjustment can start."
type SaveRevision struct {
	dex.StepDefaultsNoWaitFor[Application]
	sheet SpreadsheetService
	now   Clock
}

func (SaveRevision) GetStepOptions() *dex.StepOptions {
	return stageOptions(saveTimeout, dex.ProceedToOnExecuteFailure(ReleaseAfterFailure{}, nil))
}

func (step SaveRevision) Execute(ctx dex.Context, application Application) (*dex.StepDecision, error) {
	branch := application.Branch
	if err := step.sheet.SaveRevision(ctx, application.DraftID, application.Revised, branch.Adjustment, idempotencyKey(ctx)); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	finishedAt := step.now().UTC()
	startedAt := application.StartedAt
	outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeSaved,
		StartedAt: &startedAt, FinishedAt: &finishedAt}
	if err := recordOutcome(ctx, outcome); err != nil {
		return nil, err
	}
	if err := DraftTurn.Publish(ctx, "draft"); err != nil {
		return nil, err
	}
	return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
}

// ReleaseAfterFailure records the failed stage and hands the turn back so no other adjustment is held up.
// dex:group group-id:apply group-label:"Apply the adjustment"
// dex:explanation text:"Record the stage that failed twice and release the turn for the next adjustment."
type ReleaseAfterFailure struct {
	dex.StepDefaultsNoWaitFor[Application]
	now Clock
}

func (step ReleaseAfterFailure) Execute(ctx dex.Context, application Application) (*dex.StepDecision, error) {
	branch := application.Branch
	finishedAt := step.now().UTC()
	outcome := Outcome{Index: branch.Index, Department: branch.Adjustment.Department, Status: OutcomeFailed,
		Detail:     "failed while " + application.Stage + ": " + recoveryDetail(ctx),
		FinishedAt: &finishedAt}
	if !application.StartedAt.IsZero() {
		startedAt := application.StartedAt
		outcome.StartedAt = &startedAt
	}
	if err := recordOutcome(ctx, outcome); err != nil {
		return nil, err
	}
	if err := DraftTurn.Publish(ctx, "draft"); err != nil {
		return nil, err
	}
	return AdjustmentDone.EndBranch(ctx, branch.Round, outcome)
}

// CollectRoundReport waits for every adjustment to be saved, failed, or withdrawn, then writes the report.
// dex:group group-id:report group-label:"Report"
// dex:explanation text:"When every adjustment has an outcome, write the round report and finish the round."
type CollectRoundReport struct {
	dex.StepDefaults
}

func (CollectRoundReport) WaitFor(_ dex.Context, input CollectInput) (*dex.Wait, error) {
	return dex.Until(AdjustmentDone.ForAllBranches(input.Round)), nil
}

func (CollectRoundReport) Execute(ctx dex.Context, input CollectInput) (*dex.StepDecision, error) {
	outcomes, err := AdjustmentDone.BranchResults(ctx, input.Round)
	if err != nil {
		return nil, err
	}
	sort.Slice(outcomes, func(i, j int) bool { return outcomes[i].Index < outcomes[j].Index })
	report := BuildReport(input.RoundID, outcomes)
	if err := RoundReport.Set(ctx, report); err != nil {
		return nil, err
	}
	if err := RoundStatus.Set(ctx, RoundFinished); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(RoundResult{RoundID: input.RoundID, Outcomes: outcomes, Report: report}), nil
}
