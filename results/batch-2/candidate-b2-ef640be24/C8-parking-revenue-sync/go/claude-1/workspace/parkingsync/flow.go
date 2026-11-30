// Package parkingsync syncs parking-meter takings to the city treasury ledger.
//
// One ParkingSyncFlow is one sync agreement: a fixed number of exports, one
// every 6 hours counted from the start. See README.md for the design.
package parkingsync

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// ExportInterval is the business rhythm of the agreement.
	ExportInterval = 6 * time.Hour
	// exportAttemptTimeout is the longest one export attempt may run (2 hours
	// of work plus a small margin so a legitimate 2-hour export is not cut).
	exportAttemptTimeout = 2*time.Hour + 5*time.Minute
	// ledgerTries is the number of tries before an export counts as failed.
	ledgerTries = 3

	// OperatePermission is the one permission of every operator Action.
	OperatePermission = "parking.sync.operate"
)

// Record statuses of one export.
const (
	StatusInProgress = "in-progress"
	StatusBooked     = "booked"
	StatusSkipped    = "skipped"
	StatusFailed     = "failed" // waits for the operator's decision
	StatusRetrying   = "retrying"
)

// ---- External services (replaced by fixed-result functions in the controller) ----

// MeterService reads parking-meter takings.
type MeterService interface {
	// SumTakings returns the takings (in cents) after export sinceExport (0 = from
	// the start of the agreement) up to export upToExport. It is a pure function
	// of its arguments, so a retry returns the same amount.
	SumTakings(ctx context.Context, agreementID string, sinceExport, upToExport int) (int64, error)
}

// LedgerEntry is one booking in the treasury ledger.
type LedgerEntry struct {
	// Reference is chosen by the caller; the ledger treats repeats as one booking.
	Reference   string
	AgreementID string
	Export      int
	AmountCents int64
}

// LedgerService books entries in the treasury ledger.
type LedgerService interface {
	Book(ctx context.Context, entry LedgerEntry) error
}

// ---- Durable schema ----

var (
	AgreementID  = dex.DefineAttribute[string]("agreement-id")
	TotalExports = dex.DefineAttribute[int64]("total-exports")
	// NextExport is the number of the next export still to be scheduled;
	// TotalExports+1 once every export has been scheduled.
	NextExport = dex.DefineAttribute[int64]("next-export")
	// PendingRequest is "export-now", "skip-next" or "" (no request waiting).
	PendingRequest = dex.DefineAttribute[string]("pending-request")

	ExportsDone    = dex.DefineAttribute[int64]("exports-done") // booked + skipped
	ExportsBooked  = dex.DefineAttribute[int64]("exports-booked")
	ExportsSkipped = dex.DefineAttribute[int64]("exports-skipped")
	FailedCount    = dex.DefineAttribute[int64]("failed-count")
	// FailedExports lists the failed exports that wait for an operator decision.
	FailedExports    = dex.DefineAttribute[[]string]("failed-exports")
	HasFailedExports = dex.DefineAttribute[bool]("has-failed-exports")
	CanRequestExport = dex.DefineAttribute[bool]("can-request-export")

	// StateRevision is the lock every writer of the progress state takes. It is
	// held only by short handlers, never by an export.
	StateRevision = dex.DefineAttribute[int64]("state-revision")

	// ExportRecords holds one record per export, keyed by the export number.
	ExportRecords = dex.DefineAttributeMap[ExportRecord]("export-records")

	ExportNowRequests = dex.DefineChannel[string]("export-now-requests")
	SkipNextRequests  = dex.DefineChannel[string]("skip-next-requests")
	// OperatorDecisions has one queue per failed export (instance = export number).
	OperatorDecisions = dex.DefineChannelMap[string]("operator-decisions")
)

const (
	decisionRetry = "retry"
	decisionSkip  = "skip"
)

// StartInput starts one sync agreement.
type StartInput struct {
	AgreementID  string `json:"agreementId"`
	TotalExports int    `json:"totalExports"`
}

// ExportRecord is the durable record of one export.
type ExportRecord struct {
	Export          int    `json:"export"`
	Status          string `json:"status"`
	Origin          string `json:"origin"` // scheduled, export-now, skipped-by-operator, skipped-after-failure
	AmountCents     int64  `json:"amountCents,omitempty"`
	LedgerReference string `json:"ledgerReference,omitempty"`
	FailureReason   string `json:"failureReason,omitempty"`
	FailedRounds    int    `json:"failedRounds,omitempty"` // times the ledger rejected it after all tries
}

// ExportJob is the input of the export Steps.
type ExportJob struct {
	Export      int    `json:"export"`
	SinceExport int    `json:"sinceExport"` // takings are summed after this export
	Origin      string `json:"origin"`
}

// ScheduleSlot is the input of the scheduling Step.
type ScheduleSlot struct {
	Export      int `json:"export"`
	SinceExport int `json:"sinceExport"`
}

// ExportOutcome is the input of the Step that records a booked export.
type ExportOutcome struct {
	Job         ExportJob `json:"job"`
	AmountCents int64     `json:"amountCents"`
	Reference   string    `json:"reference"`
}

// DecisionInput selects one failed export.
type DecisionInput struct {
	Export int64 `json:"export"`
}

// FailedExport is a failed export that waits for an operator decision.
type FailedExport struct {
	Export int    `json:"export"`
	Reason string `json:"reason"`
}

// SyncState is what operators read.
type SyncState struct {
	AgreementID    string         `json:"agreementId"`
	TotalExports   int            `json:"totalExports"`
	ExportsDone    int            `json:"exportsDone"` // booked + skipped
	ExportsBooked  int            `json:"exportsBooked"`
	ExportsSkipped int            `json:"exportsSkipped"`
	NextExport     int            `json:"nextExport"` // TotalExports+1 when all are scheduled
	PendingRequest string         `json:"pendingRequest,omitempty"`
	FailedExports  []FailedExport `json:"failedExports"` // waiting for a decision
	Exports        []ExportRecord `json:"exports"`
}

// Result is the output of the completed agreement.
type Result struct {
	AgreementID string `json:"agreementId"`
	Booked      int    `json:"booked"`
	Skipped     int    `json:"skipped"`
}

// ---- Flow ----

// ParkingSyncFlow is one sync agreement.
type ParkingSyncFlow struct {
	dex.FlowDefaults
	meter  MeterService
	ledger LedgerService
}

func NewParkingSyncFlow(meter MeterService, ledger LedgerService) *ParkingSyncFlow {
	return &ParkingSyncFlow{meter: meter, ledger: ledger}
}

func (flow *ParkingSyncFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startAgreement{}),
		dex.DefineStep(scheduleExport{}),
		dex.DefineStep(runExport{meter: flow.meter, ledger: flow.ledger}),
		dex.DefineStep(recordBookedExport{}),
		dex.DefineStep(recordFailedExport{}),
		dex.DefineStep(awaitOperatorDecision{}),
	}
}

func (*ParkingSyncFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			AgreementID, TotalExports, NextExport, PendingRequest,
			ExportsDone, ExportsBooked, ExportsSkipped, FailedCount, FailedExports,
			HasFailedExports, CanRequestExport, StateRevision, ExportRecords,
		},
		Channels: []dex.ChannelDef{ExportNowRequests, SkipNextRequests, OperatorDecisions},
	}
}

func (flow *ParkingSyncFlow) GetRPCs() []dex.RPCDef {
	stateLock := []dex.AttributeLock{dex.LockAttribute(StateRevision)}
	loadRecords := []dex.AttributeDef{ExportRecords}
	return []dex.RPCDef{
		dex.DefineRPC(flow.RequestExportNow, &dex.RPCOptions{
			Action: dex.DefineAction("Export next now",
				dex.WhenAttributeMatches(CanRequestExport, dex.AttributeMatchEqual(true)),
				dex.ActionRequiresPermission(OperatePermission)),
			LockAttributes: stateLock,
		}),
		dex.DefineRPC(flow.RequestSkipNextExport, &dex.RPCOptions{
			Action: dex.DefineAction("Skip next export",
				dex.WhenAttributeMatches(CanRequestExport, dex.AttributeMatchEqual(true)),
				dex.ActionRequiresPermission(OperatePermission)),
			LockAttributes: stateLock,
		}),
		dex.DefineRPC(flow.RetryFailedExport, &dex.RPCOptions{
			Action: dex.DefineAction("Retry failed export",
				dex.WhenAttributeMatches(HasFailedExports, dex.AttributeMatchEqual(true)),
				dex.ActionRequiresPermission(OperatePermission)),
			LockAttributes:    stateLock,
			LoadAttributeMaps: loadRecords,
		}),
		dex.DefineRPC(flow.SkipFailedExport, &dex.RPCOptions{
			Action: dex.DefineAction("Skip failed export",
				dex.WhenAttributeMatches(HasFailedExports, dex.AttributeMatchEqual(true)),
				dex.ActionRequiresPermission(OperatePermission)),
			LockAttributes:    stateLock,
			LoadAttributeMaps: loadRecords,
		}),
		dex.DefineRPC(flow.GetSyncState, &dex.RPCOptions{LoadAttributeMaps: loadRecords}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// ---- Steps ----

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Validate the agreement, record its settings and arm the first export."
type startAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (startAgreement) Execute(ctx dex.Context, input StartInput) (*dex.StepDecision, error) {
	if input.TotalExports <= 0 || input.AgreementID == "" {
		return dex.ForceFail("agreement needs an id and a positive number of exports"), nil
	}
	if err := setAll(
		AgreementID.Set(ctx, input.AgreementID),
		TotalExports.Set(ctx, int64(input.TotalExports)),
		NextExport.Set(ctx, 1),
		PendingRequest.Set(ctx, ""),
		StateRevision.Set(ctx, 0),
		ExportsDone.Set(ctx, 0),
		ExportsBooked.Set(ctx, 0),
		ExportsSkipped.Set(ctx, 0),
		FailedCount.Set(ctx, 0),
		FailedExports.Set(ctx, []string{}),
		HasFailedExports.Set(ctx, false),
		CanRequestExport.Set(ctx, true),
	); err != nil {
		return nil, err
	}
	return dex.GoTo(scheduleExport{}, ScheduleSlot{Export: 1, SinceExport: 0}), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours, or an operator's export-now or skip request, then run or skip the next export and restart the rhythm."
type scheduleExport struct {
	dex.StepDefaults
}

func (scheduleExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(StateRevision)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{ExportRecords},
	}
}

// Channels are declared before the Timer: when several are ready at once, the
// operator's request wins.
func (scheduleExport) WaitFor(_ dex.Context, _ ScheduleSlot) (*dex.Wait, error) {
	return dex.AnyOf(
		ExportNowRequests.ForOne(),
		SkipNextRequests.ForOne(),
		dex.Timer(ExportInterval),
	), nil
}

func (scheduleExport) Execute(ctx dex.Context, slot ScheduleSlot) (*dex.StepDecision, error) {
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return nil, err
	}
	last := int64(slot.Export) >= total

	origin := "scheduled"
	skip := false
	if !ctx.HasTimerFired() {
		now, err := ExportNowRequests.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(now) > 0 {
			origin = "export-now"
		} else {
			skip = true
			origin = "skipped-by-operator"
		}
		if err := PendingRequest.Set(ctx, ""); err != nil {
			return nil, err
		}
	}
	if err := NextExport.Set(ctx, int64(slot.Export)+1); err != nil {
		return nil, err
	}

	if skip {
		// A skipped export counts as that export. The 6-hour rhythm restarts now
		// because the next scheduleExport starts its Timer from here.
		record := ExportRecord{Export: slot.Export, Status: StatusSkipped, Origin: origin}
		if err := ExportRecords.Set(ctx, exportKey(slot.Export), record); err != nil {
			return nil, err
		}
		if last {
			_, result, err := closeIfDone(ctx)
			if err != nil {
				return nil, err
			}
			return dex.GracefulComplete(result), nil
		}
		if err := refreshProgress(ctx); err != nil {
			return nil, err
		}
		return dex.GoTo(scheduleExport{}, ScheduleSlot{Export: slot.Export + 1, SinceExport: slot.SinceExport}), nil
	}

	record := ExportRecord{Export: slot.Export, Status: StatusInProgress, Origin: origin}
	if err := ExportRecords.Set(ctx, exportKey(slot.Export), record); err != nil {
		return nil, err
	}
	if err := refreshProgress(ctx); err != nil {
		return nil, err
	}
	job := ExportJob{Export: slot.Export, SinceExport: slot.SinceExport, Origin: origin}
	if last {
		return dex.GoTo(runExport{}, job), nil
	}
	// The export and the next wait start together, so a slow export never shifts
	// the rhythm. The next Timer starts now: after an export-now it restarts the 6 hours.
	return dex.GoToMany(
		dex.MovementOf(runExport{}, job),
		dex.MovementOf(scheduleExport{}, ScheduleSlot{Export: slot.Export + 1, SinceExport: slot.Export}),
	), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger under a stable reference."
type runExport struct {
	dex.StepDefaultsNoWaitFor[ExportJob]
	meter  MeterService
	ledger LedgerService
}

func (runExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: exportAttemptTimeout,
		HeartbeatTimeout:     exportAttemptTimeout,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    ledgerTries,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordFailedExport{}, nil),
	}
}

func (step runExport) Execute(ctx dex.Context, job ExportJob) (*dex.StepDecision, error) {
	agreementID, err := AgreementID.Get(ctx)
	if err != nil {
		return nil, err
	}
	amount, err := step.meter.SumTakings(ctx, agreementID, job.SinceExport, job.Export)
	if err != nil {
		return nil, fmt.Errorf("summing takings for export %d: %w", job.Export, err)
	}
	// The reference is fixed per export of this agreement, so every retry and every
	// operator retry books the export at most once.
	reference := ExportReference(ctx.FlowID(), job.Export)
	if err := step.ledger.Book(ctx, LedgerEntry{
		Reference: reference, AgreementID: agreementID, Export: job.Export, AmountCents: amount,
	}); err != nil {
		return nil, fmt.Errorf("booking export %d in the ledger: %w", job.Export, err)
	}
	return dex.GoTo(recordBookedExport{}, ExportOutcome{Job: job, AmountCents: amount, Reference: reference}), nil
}

// ExportReference is the ledger reference of one export of one agreement.
func ExportReference(flowID string, export int) string {
	return fmt.Sprintf("%s/export-%d", flowID, export)
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record the booked export and finish the agreement when it was the last open one."
type recordBookedExport struct {
	dex.StepDefaultsNoWaitFor[ExportOutcome]
}

func (recordBookedExport) GetStepOptions() *dex.StepOptions { return progressStepOptions() }

func (recordBookedExport) Execute(ctx dex.Context, outcome ExportOutcome) (*dex.StepDecision, error) {
	record, err := ExportRecords.Get(ctx, exportKey(outcome.Job.Export))
	if err != nil {
		return nil, err
	}
	record.Status = StatusBooked
	record.AmountCents = outcome.AmountCents
	record.LedgerReference = outcome.Reference
	record.FailureReason = ""
	if err := ExportRecords.Set(ctx, exportKey(outcome.Job.Export), record); err != nil {
		return nil, err
	}
	allScheduled, result, err := closeIfDone(ctx)
	if err != nil {
		return nil, err
	}
	if !allScheduled {
		return dex.DeadEnd(), nil
	}
	return dex.GracefulComplete(result), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record why the ledger rejected the export so the on-call operator can see it."
type recordFailedExport struct {
	dex.StepDefaultsNoWaitFor[ExportJob]
}

func (recordFailedExport) GetStepOptions() *dex.StepOptions { return progressStepOptions() }

func (recordFailedExport) Execute(ctx dex.Context, job ExportJob) (*dex.StepDecision, error) {
	reason := "unknown failure"
	if failure := ctx.RecoveryError(); failure != nil {
		reason = failure.Detail
		if failure.IsMethodTimeout() {
			reason = "export exceeded its time limit: " + reason
		}
	}
	record, err := ExportRecords.Get(ctx, exportKey(job.Export))
	if err != nil {
		return nil, err
	}
	record.Status = StatusFailed
	record.FailureReason = reason
	record.FailedRounds++
	if err := ExportRecords.Set(ctx, exportKey(job.Export), record); err != nil {
		return nil, err
	}
	if err := refreshProgress(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitOperatorDecision{}, job), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this failed export, then apply the decision."
type awaitOperatorDecision struct {
	dex.StepDefaults
}

func (awaitOperatorDecision) GetStepOptions() *dex.StepOptions {
	options := progressStepOptions()
	return options
}

func (awaitOperatorDecision) WaitFor(_ dex.Context, job ExportJob) (*dex.Wait, error) {
	return dex.Until(OperatorDecisions.ForOne(exportKey(job.Export))), nil
}

func (awaitOperatorDecision) Execute(ctx dex.Context, job ExportJob) (*dex.StepDecision, error) {
	decisions, err := OperatorDecisions.GetConditionResults(ctx, exportKey(job.Export))
	if err != nil {
		return nil, err
	}
	if len(decisions) == 0 {
		return nil, errors.New("no operator decision was consumed")
	}
	record, err := ExportRecords.Get(ctx, exportKey(job.Export))
	if err != nil {
		return nil, err
	}
	if decisions[0] == decisionRetry {
		record.Status = StatusRetrying
		if err := ExportRecords.Set(ctx, exportKey(job.Export), record); err != nil {
			return nil, err
		}
		if err := refreshProgress(ctx); err != nil {
			return nil, err
		}
		return dex.GoTo(runExport{}, job), nil
	}
	record.Status = StatusSkipped
	record.Origin = "skipped-after-failure"
	if err := ExportRecords.Set(ctx, exportKey(job.Export), record); err != nil {
		return nil, err
	}
	allScheduled, result, err := closeIfDone(ctx)
	if err != nil {
		return nil, err
	}
	if !allScheduled {
		return dex.DeadEnd(), nil
	}
	return dex.GracefulComplete(result), nil
}

// progressStepOptions are the options of every short Step that writes progress.
func progressStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(StateRevision)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{ExportRecords},
	}
}

// closeIfDone refreshes progress after an export is booked or skipped and
// reports whether every export is scheduled, with the agreement's result. The
// agreement ends once that holds and no failed export waits for a decision:
// graceful completion waits for the other open branches, and a failed export
// keeps its branch open in awaitOperatorDecision. The caller returns the decision.
func closeIfDone(ctx dex.Context) (allScheduled bool, result Result, err error) {
	if err := refreshProgress(ctx); err != nil {
		return false, Result{}, err
	}
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return false, Result{}, err
	}
	next, err := NextExport.Get(ctx)
	if err != nil {
		return false, Result{}, err
	}
	if next <= total {
		return false, Result{}, nil
	}
	agreement, err := AgreementID.Get(ctx)
	if err != nil {
		return false, Result{}, err
	}
	booked, err := ExportsBooked.Get(ctx)
	if err != nil {
		return false, Result{}, err
	}
	skipped, err := ExportsSkipped.Get(ctx)
	if err != nil {
		return false, Result{}, err
	}
	return true, Result{AgreementID: agreement, Booked: int(booked), Skipped: int(skipped)}, nil
}

// refreshProgress recomputes every progress Attribute from the export records,
// which are the single source of truth. The caller holds the StateRevision lock
// and has loaded ExportRecords.
func refreshProgress(ctx dex.Context) error {
	var booked, skipped int64
	var failed []FailedExport
	for _, key := range ExportRecords.AllInstanceKeys(ctx) {
		record, err := ExportRecords.Get(ctx, key)
		if err != nil {
			return err
		}
		switch record.Status {
		case StatusBooked:
			booked++
		case StatusSkipped:
			skipped++
		case StatusFailed:
			failed = append(failed, FailedExport{Export: record.Export, Reason: record.FailureReason})
		}
	}
	sort.Slice(failed, func(i, j int) bool { return failed[i].Export < failed[j].Export })
	lines := make([]string, 0, len(failed))
	for _, entry := range failed {
		lines = append(lines, fmt.Sprintf("export %d: %s", entry.Export, entry.Reason))
	}

	total, err := TotalExports.Get(ctx)
	if err != nil {
		return err
	}
	next, err := NextExport.Get(ctx)
	if err != nil {
		return err
	}
	pending, err := PendingRequest.Get(ctx)
	if err != nil {
		return err
	}
	revision, err := StateRevision.Get(ctx)
	if err != nil {
		return err
	}
	return setAll(
		ExportsBooked.Set(ctx, booked),
		ExportsSkipped.Set(ctx, skipped),
		ExportsDone.Set(ctx, booked+skipped),
		FailedCount.Set(ctx, int64(len(failed))),
		FailedExports.Set(ctx, lines),
		HasFailedExports.Set(ctx, len(failed) > 0),
		CanRequestExport.Set(ctx, next <= total && pending == ""),
		StateRevision.Set(ctx, revision+1),
	)
}

// ---- RPCs ----

// RequestExportNow makes the next export happen right now. It counts as that export.
func (*ParkingSyncFlow) RequestExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return requestNext(ctx, "export-now", ExportNowRequests)
}

// RequestSkipNextExport skips the next export. It counts as that export.
func (*ParkingSyncFlow) RequestSkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	return requestNext(ctx, "skip-next", SkipNextRequests)
}

func requestNext(ctx dex.Context, kind string, channel dex.Channel[string]) (*dex.RPCResult[dex.None], error) {
	total, err := TotalExports.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return rejected("the agreement is still starting")
	}
	if err != nil {
		return nil, err
	}
	next, err := NextExport.Get(ctx)
	if err != nil {
		return nil, err
	}
	if next > total {
		return rejected("every export of the agreement is already scheduled")
	}
	pending, err := PendingRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	if pending != "" {
		return rejected("a " + pending + " request already waits for the next export")
	}
	if err := PendingRequest.Set(ctx, kind); err != nil {
		return nil, err
	}
	if err := CanRequestExport.Set(ctx, false); err != nil {
		return nil, err
	}
	if err := channel.Publish(ctx, kind); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:input field-name:export value-type:int64 source:user required:true description:"Number of the failed export"
func (*ParkingSyncFlow) RetryFailedExport(ctx dex.Context, input DecisionInput) (*dex.RPCResult[dex.None], error) {
	return decideFailedExport(ctx, input, decisionRetry, StatusRetrying)
}

// dex:input field-name:export value-type:int64 source:user required:true description:"Number of the failed export"
func (*ParkingSyncFlow) SkipFailedExport(ctx dex.Context, input DecisionInput) (*dex.RPCResult[dex.None], error) {
	return decideFailedExport(ctx, input, decisionSkip, StatusSkipped)
}

// decideFailedExport records one operator decision for one failed export. The
// status leaves "failed" under the lock, so each failed export is decided once.
func decideFailedExport(ctx dex.Context, input DecisionInput, decision, nextStatus string) (*dex.RPCResult[dex.None], error) {
	key := exportKey(int(input.Export))
	known := false
	for _, existing := range ExportRecords.AllInstanceKeys(ctx) {
		if existing == key {
			known = true
		}
	}
	if !known {
		return rejected(fmt.Sprintf("export %d does not exist", input.Export))
	}
	record, err := ExportRecords.Get(ctx, key)
	if err != nil {
		return nil, err
	}
	if record.Status != StatusFailed {
		return rejected(fmt.Sprintf("export %d is %s, not waiting for a decision", input.Export, record.Status))
	}
	// The status stays "retrying"/"skipped" until awaitOperatorDecision applies it;
	// either way it no longer waits for a decision.
	record.Status = nextStatus
	if err := ExportRecords.Set(ctx, key, record); err != nil {
		return nil, err
	}
	if err := refreshProgress(ctx); err != nil {
		return nil, err
	}
	if err := OperatorDecisions.Publish(ctx, key, decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// ErrRejected is returned by an operator RPC the Flow refuses; its writes are discarded.
var ErrRejected = errors.New("request rejected")

func rejected(reason string) (*dex.RPCResult[dex.None], error) {
	return nil, fmt.Errorf("%w: %s", ErrRejected, reason)
}

// GetSyncState is the operator's read: exports done and failed exports waiting.
func (*ParkingSyncFlow) GetSyncState(ctx dex.Context, _ dex.None) (*dex.RPCResult[SyncState], error) {
	var state SyncState
	var err error
	if state.AgreementID, err = AgreementID.Get(ctx); err != nil {
		var notFound *dex.AttributeNotFoundError
		if errors.As(err, &notFound) {
			return &dex.RPCResult[SyncState]{Output: SyncState{FailedExports: []FailedExport{}, Exports: []ExportRecord{}}}, nil
		}
		return nil, err
	}
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return nil, err
	}
	next, err := NextExport.Get(ctx)
	if err != nil {
		return nil, err
	}
	pending, err := PendingRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.TotalExports, state.NextExport, state.PendingRequest = int(total), int(next), pending
	state.FailedExports = []FailedExport{}
	state.Exports = []ExportRecord{}
	for _, key := range ExportRecords.AllInstanceKeys(ctx) {
		record, err := ExportRecords.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		state.Exports = append(state.Exports, record)
		switch record.Status {
		case StatusBooked:
			state.ExportsBooked++
		case StatusSkipped:
			state.ExportsSkipped++
		case StatusFailed:
			state.FailedExports = append(state.FailedExports, FailedExport{Export: record.Export, Reason: record.FailureReason})
		}
	}
	state.ExportsDone = state.ExportsBooked + state.ExportsSkipped
	sort.Slice(state.Exports, func(i, j int) bool { return state.Exports[i].Export < state.Exports[j].Export })
	sort.Slice(state.FailedExports, func(i, j int) bool { return state.FailedExports[i].Export < state.FailedExports[j].Export })
	return &dex.RPCResult[SyncState]{Output: state}, nil
}

// ---- Dex Web views ----

// dex:field attribute-key:exports-done value-type:int64 editable:false description:"Exports booked or skipped"
// dex:field attribute-key:total-exports value-type:int64 editable:false description:"Exports in the agreement"
// dex:field attribute-key:failed-count value-type:int64 editable:false description:"Failed exports waiting for a decision"
func (*ParkingSyncFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	done := optionalInt(ExportsDone.Get(ctx))
	total := optionalInt(TotalExports.Get(ctx))
	failed := optionalInt(FailedCount.Get(ctx))
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"exports-done":  done,
		"total-exports": total,
		"failed-count":  failed,
	}}, nil
}

// dex:field attribute-key:agreement-id value-type:string editable:false description:"Agreement"
// dex:field attribute-key:total-exports value-type:int64 editable:false description:"Exports in the agreement"
// dex:field attribute-key:exports-done value-type:int64 editable:false description:"Exports booked or skipped"
// dex:field attribute-key:exports-booked value-type:int64 editable:false description:"Exports booked"
// dex:field attribute-key:exports-skipped value-type:int64 editable:false description:"Exports skipped"
// dex:field attribute-key:next-export value-type:int64 editable:false description:"Next export to schedule"
// dex:field attribute-key:pending-request value-type:string editable:false description:"Operator request waiting for the next export"
// dex:field attribute-key:failed-exports value-type:string-array editable:false description:"Failed exports waiting for a decision"
func (*ParkingSyncFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	agreement := optionalString(AgreementID.Get(ctx))
	total := optionalInt(TotalExports.Get(ctx))
	done := optionalInt(ExportsDone.Get(ctx))
	booked := optionalInt(ExportsBooked.Get(ctx))
	skipped := optionalInt(ExportsSkipped.Get(ctx))
	next := optionalInt(NextExport.Get(ctx))
	pending := optionalString(PendingRequest.Get(ctx))
	failed, _ := FailedExports.Get(ctx)
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"agreement-id":    agreement,
		"total-exports":   total,
		"exports-done":    done,
		"exports-booked":  booked,
		"exports-skipped": skipped,
		"next-export":     next,
		"pending-request": pending,
		"failed-exports":  failed,
	}}, nil
}

// ---- helpers ----

func exportKey(export int) string { return strconv.Itoa(export) }

func setAll(errs ...error) error { return errors.Join(errs...) }

func optionalInt(value int64, err error) any {
	if err != nil {
		return nil
	}
	return value
}

func optionalString(value string, err error) any {
	if err != nil {
		return nil
	}
	return value
}
