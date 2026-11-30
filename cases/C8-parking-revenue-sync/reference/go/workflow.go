// Package parkingrevenuesync exports parking takings to the treasury ledger every 6 hours.
package parkingrevenuesync

import (
	"cmp"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// SyncAgreement is the start input: one agreement and its fixed number of exports.
type SyncAgreement struct {
	AgreementID string `json:"agreementId"`
	ExportCount int    `json:"exportCount"`
}

// ExportSlot is one export occurrence; it is the input of every Step after the start.
type ExportSlot struct {
	AgreementID  string `json:"agreementId"`
	ExportNumber int    `json:"exportNumber"`
	ExportCount  int    `json:"exportCount"`
}

// FailedExport is one export the ledger rejected, waiting for the operator.
type FailedExport struct {
	ExportNumber int    `json:"exportNumber"`
	Reason       string `json:"reason"`
}

// SyncStatus is what operators read.
type SyncStatus struct {
	ExportsDone                   int            `json:"exportsDone"`
	FailedExportsAwaitingDecision []FailedExport `json:"failedExportsAwaitingDecision"`
}

const (
	exportInterval     = 6 * time.Hour
	exportAttemptLimit = 2*time.Hour + 30*time.Minute
	// exportRetryBudget covers three full attempts plus backoff, so a slow rejection still gets its third try.
	exportRetryBudget = 8 * time.Hour
)

var (
	// ExportsDone counts exports booked or skipped so far.
	ExportsDone = dex.DefineAttribute[int]("exports-done")
	// FailedExports holds failed exports waiting for the operator, keyed by export number.
	FailedExports = dex.DefineAttributeMap[FailedExport]("failed-exports")

	ExportNowRequests      = dex.DefineChannel[dex.None]("export-now")
	SkipNextExportRequests = dex.DefineChannel[dex.None]("skip-next-export")
	// RetryExportDecisions and SkipExportDecisions are keyed by export number.
	RetryExportDecisions = dex.DefineChannelMap[dex.None]("retry-failed-export")
	SkipExportDecisions  = dex.DefineChannelMap[dex.None]("skip-failed-export")
)

// ParkingRevenueSyncFlow runs one sync agreement.
type ParkingRevenueSyncFlow struct {
	dex.FlowDefaults
	meters FakeParkingMeterService
	ledger FakeTreasuryLedger
}

// NewParkingRevenueSyncFlow returns the Flow over its meter and ledger services.
func NewParkingRevenueSyncFlow(meters FakeParkingMeterService, ledger FakeTreasuryLedger) *ParkingRevenueSyncFlow {
	return &ParkingRevenueSyncFlow{meters: meters, ledger: ledger}
}

func (flow *ParkingRevenueSyncFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartAgreement{}),
		dex.DefineStep(WaitForNextExport{}),
		dex.DefineStep(BookExport{meters: flow.meters, ledger: flow.ledger}),
		dex.DefineStep(RecordExportBooked{}),
		dex.DefineStep(RecordExportFailure{}),
		dex.DefineStep(AwaitOperatorDecision{}),
	}
}

func (flow *ParkingRevenueSyncFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.ExportNow, nil),
		dex.DefineRPC(flow.SkipNextExport, nil),
		dex.DefineRPC(flow.RetryFailedExport, nil),
		dex.DefineRPC(flow.SkipFailedExport, nil),
		dex.DefineRPC(flow.GetSyncStatus, &dex.RPCOptions{LoadAttributeMaps: []dex.AttributeDef{FailedExports}}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ParkingRevenueSyncFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ExportsDone, FailedExports},
		Channels: []dex.ChannelDef{
			ExportNowRequests, SkipNextExportRequests, RetryExportDecisions, SkipExportDecisions,
		},
	}
}

// ExportNow runs the next export now; the 6-hour rhythm restarts from it.
func (*ParkingRevenueSyncFlow) ExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := ExportNowRequests.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// SkipNextExport skips the next export; it counts as that export and the rhythm restarts.
func (*ParkingRevenueSyncFlow) SkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := SkipNextExportRequests.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// FailedExportDecisionOptions locks and loads one failed export, so only one decision is accepted per failure.
func FailedExportDecisionOptions(exportNumber int) dex.RPCInvokeOptions {
	key := exportKey(exportNumber)
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(FailedExports, key)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{FailedExports.Load(key)},
	}
}

// claimFailedExport removes the export from the waiting set; it returns false when it was not waiting.
func claimFailedExport(ctx dex.Context, exportNumber int) (bool, error) {
	key := exportKey(exportNumber)
	_, err := FailedExports.Get(ctx, key)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, FailedExports.Delete(ctx, key)
}

// RetryFailedExport retries one failed export; it returns false when that export waits for no decision.
// Invoke it with FailedExportDecisionOptions: the instance lock makes the claim atomic.
func (*ParkingRevenueSyncFlow) RetryFailedExport(ctx dex.Context, exportNumber int) (*dex.RPCResult[bool], error) {
	claimed, err := claimFailedExport(ctx, exportNumber)
	if err != nil || !claimed {
		return &dex.RPCResult[bool]{Output: false}, err
	}
	if err := RetryExportDecisions.Publish(ctx, exportKey(exportNumber), nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// SkipFailedExport skips one failed export; it returns false when that export waits for no decision.
// Invoke it with FailedExportDecisionOptions: the instance lock makes the claim atomic.
func (*ParkingRevenueSyncFlow) SkipFailedExport(ctx dex.Context, exportNumber int) (*dex.RPCResult[bool], error) {
	claimed, err := claimFailedExport(ctx, exportNumber)
	if err != nil || !claimed {
		return &dex.RPCResult[bool]{Output: false}, err
	}
	if err := SkipExportDecisions.Publish(ctx, exportKey(exportNumber), nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// GetSyncStatus reads how many exports are done and which failed exports wait for a decision.
func (*ParkingRevenueSyncFlow) GetSyncStatus(ctx dex.Context, _ dex.None) (*dex.RPCResult[SyncStatus], error) {
	done, err := readExportsDone(ctx)
	if err != nil {
		return nil, err
	}
	waiting := []FailedExport{}
	for _, key := range FailedExports.AllInstanceKeys(ctx) {
		failed, err := FailedExports.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		waiting = append(waiting, failed)
	}
	slices.SortFunc(waiting, compareFailedExports)
	return &dex.RPCResult[SyncStatus]{Output: SyncStatus{ExportsDone: done, FailedExportsAwaitingDecision: waiting}}, nil
}

// GetDexSummary shows no fields; operators read GetSyncStatus.
func (*ParkingRevenueSyncFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows no fields; operators read GetSyncStatus.
func (*ParkingRevenueSyncFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Validate the export count and start waiting for the first export."
type StartAgreement struct {
	dex.StepDefaultsNoWaitFor[SyncAgreement]
}

func (StartAgreement) Execute(_ dex.Context, agreement SyncAgreement) (*dex.StepDecision, error) {
	if agreement.ExportCount <= 0 {
		return dex.ForceFail("the export count must be positive"), nil
	}
	return dex.GoTo(WaitForNextExport{}, ExportSlot{
		AgreementID:  agreement.AgreementID,
		ExportNumber: 1,
		ExportCount:  agreement.ExportCount,
	}), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours or for an operator's run-now or skip, then start the export and the next wait together."
type WaitForNextExport struct {
	dex.StepDefaults
}

func (WaitForNextExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ExportsDone)}}
}

func (WaitForNextExport) WaitFor(_ dex.Context, _ ExportSlot) (*dex.Wait, error) {
	return dex.AnyOf(
		dex.Timer(exportInterval),
		ExportNowRequests.ForOne(),
		SkipNextExportRequests.ForOne(),
	), nil
}

func (WaitForNextExport) Execute(ctx dex.Context, slot ExportSlot) (*dex.StepDecision, error) {
	skipped, err := SkipNextExportRequests.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(skipped) > 0 {
		if err := addExportDone(ctx); err != nil {
			return nil, err
		}
		if isLastExport(slot) {
			return dex.GracefulComplete(nil), nil
		}
		return dex.GoTo(WaitForNextExport{}, nextSlot(slot)), nil
	}
	if isLastExport(slot) {
		return dex.GoTo(BookExport{}, slot), nil
	}
	return dex.GoToMany(
		dex.MovementOf(BookExport{}, slot),
		dex.MovementOf(WaitForNextExport{}, nextSlot(slot)),
	), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger once."
type BookExport struct {
	dex.StepDefaultsNoWaitFor[ExportSlot]
	meters FakeParkingMeterService
	ledger FakeTreasuryLedger
}

func (BookExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: exportAttemptLimit,
		HeartbeatTimeout:     exportAttemptLimit,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    30 * time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    3,
			TotalDuration:      exportRetryBudget,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(RecordExportFailure{}, nil),
	}
}

func (step BookExport) Execute(ctx dex.Context, slot ExportSlot) (*dex.StepDecision, error) {
	amountCents, err := step.meters.SumTakingsSincePreviousExport(slot.AgreementID, slot.ExportNumber)
	if err != nil {
		return nil, err
	}
	// Stable across retries, operator retries, and Worker restarts.
	reference := fmt.Sprintf("%s-export-%d", ctx.FlowID(), slot.ExportNumber)
	if _, err := step.ledger.BookTakings(reference, slot.ExportNumber, amountCents); err != nil {
		return nil, err
	}
	return dex.GoTo(RecordExportBooked{}, slot), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Count the booked export and complete the agreement after the last one."
type RecordExportBooked struct {
	dex.StepDefaultsNoWaitFor[ExportSlot]
}

func (RecordExportBooked) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ExportsDone)}}
}

func (RecordExportBooked) Execute(ctx dex.Context, slot ExportSlot) (*dex.StepDecision, error) {
	if err := addExportDone(ctx); err != nil {
		return nil, err
	}
	if isLastExport(slot) {
		return dex.GracefulComplete(nil), nil
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record which export the ledger rejected and why, for the on-call operator."
type RecordExportFailure struct {
	dex.StepDefaultsNoWaitFor[ExportSlot]
}

func (RecordExportFailure) Execute(ctx dex.Context, slot ExportSlot) (*dex.StepDecision, error) {
	reason := "the treasury ledger rejected the export"
	if failure := ctx.RecoveryError(); failure != nil {
		reason = failure.Detail
	}
	failed := FailedExport{ExportNumber: slot.ExportNumber, Reason: reason}
	if err := FailedExports.Set(ctx, exportKey(slot.ExportNumber), failed); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitOperatorDecision{}, slot), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this failed export."
type AwaitOperatorDecision struct {
	dex.StepDefaults
}

func (AwaitOperatorDecision) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(ExportsDone)}}
}

func (AwaitOperatorDecision) WaitFor(_ dex.Context, slot ExportSlot) (*dex.Wait, error) {
	key := exportKey(slot.ExportNumber)
	return dex.AnyOf(
		RetryExportDecisions.ForOne(key),
		SkipExportDecisions.ForOne(key),
	), nil
}

func (AwaitOperatorDecision) Execute(ctx dex.Context, slot ExportSlot) (*dex.StepDecision, error) {
	// The decision RPC already removed this export from the waiting set.
	retries, err := RetryExportDecisions.GetConditionResults(ctx, exportKey(slot.ExportNumber))
	if err != nil {
		return nil, err
	}
	if len(retries) > 0 {
		return dex.GoTo(BookExport{}, slot), nil
	}
	if err := addExportDone(ctx); err != nil {
		return nil, err
	}
	if isLastExport(slot) {
		return dex.GracefulComplete(nil), nil
	}
	return dex.DeadEnd(), nil
}

func exportKey(exportNumber int) string {
	return strconv.Itoa(exportNumber)
}

func isLastExport(slot ExportSlot) bool {
	return slot.ExportNumber == slot.ExportCount
}

func nextSlot(slot ExportSlot) ExportSlot {
	slot.ExportNumber++
	return slot
}

func compareFailedExports(left, right FailedExport) int {
	return cmp.Compare(left.ExportNumber, right.ExportNumber)
}

func readExportsDone(ctx dex.Context) (int, error) {
	done, err := ExportsDone.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return 0, nil
	}
	return done, err
}

func addExportDone(ctx dex.Context) error {
	done, err := readExportsDone(ctx)
	if err != nil {
		return err
	}
	return ExportsDone.Set(ctx, done+1)
}

var _ dex.Flow = (*ParkingRevenueSyncFlow)(nil)
