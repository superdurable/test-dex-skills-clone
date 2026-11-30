// Package parkingsync keeps a fixed-length agreement that exports parking
// meter takings to the city treasury ledger every 6 hours.
package parkingsync

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// ExportInterval is the rhythm between exports.
const ExportInterval = 6 * time.Hour

// ExportDuration is the longest an export may take.
const ExportDuration = 2 * time.Hour

// Export outcome statuses, stored per export number.
const (
	StatusRunning         = "running"
	StatusBooked          = "booked"
	StatusSkipped         = "skipped"               // operator skipped the scheduled export
	StatusFailed          = "failed"                // waits for the operator's decision
	StatusRetryRequested  = "retry-requested"       // decided, not yet picked up
	StatusSkipRequested   = "skip-requested"        // decided, not yet picked up
	StatusSkippedAfterErr = "skipped-after-failure" // operator skipped a failed export
)

// TakingsService sums meter takings. Defined by the parking department.
type TakingsService interface {
	// SumTakingsSince sums takings collected since export sinceSeq (0 = since
	// the agreement began) up to the cut-off of export seq. It is a pure
	// function of its arguments, so retries return the same sum.
	SumTakingsSince(ctx context.Context, sinceSeq, seq int) (cents int64, err error)
}

// LedgerService is the city treasury ledger. Repeated bookings with the same
// reference count as one.
type LedgerService interface {
	Book(ctx context.Context, reference string, cents int64) error
}

// ---- schema ----

var (
	// TotalExports is the agreement's fixed number of exports.
	TotalExports = dex.DefineAttribute[int]("total-exports")
	// NextExportNumber is the scheduler's next slot; Total+1 once all slots are used.
	NextExportNumber = dex.DefineAttribute[int]("next-export-number")
	// ExportOutcomes holds one record per export number (key: decimal number).
	ExportOutcomes = dex.DefineAttributeMap[ExportOutcome]("export-outcomes")

	TriggerExportNow = dex.DefineChannel[dex.None]("trigger-export-now")
	SkipNextExport   = dex.DefineChannel[dex.None]("skip-next-export")
	// OperatorDecisions has one queue per failed export number.
	OperatorDecisions = dex.DefineChannelMap[OperatorDecision]("operator-decisions")
)

// ExportOutcome is the durable record of one export.
type ExportOutcome struct {
	Number    int    `json:"number"`
	Status    string `json:"status"`
	Reference string `json:"reference,omitempty"`
	Cents     int64  `json:"cents,omitempty"`
	Failure   string `json:"failure,omitempty"`
}

// OperatorDecision is the on-call operator's choice for one failed export.
type OperatorDecision struct {
	Retry bool `json:"retry"`
}

// AgreementInput starts an agreement.
type AgreementInput struct {
	TotalExports int `json:"totalExports"`
}

// ExportRequest is the input of the export Steps.
type ExportRequest struct {
	Number int `json:"number"`
	// SinceNumber is the last export that actually ran before this one (0 = none).
	SinceNumber int   `json:"sinceNumber"`
	Cents       int64 `json:"cents,omitempty"`
}

// ScheduleSlot is the input of the scheduler Step.
type ScheduleSlot struct {
	Number        int `json:"number"`
	LastRanNumber int `json:"lastRanNumber"`
}

// AgreementState is what operators read.
type AgreementState struct {
	TotalExports     int             `json:"totalExports"`
	NextScheduled    int             `json:"nextScheduled"` // 0 when every slot is used
	Done             int             `json:"done"`          // booked + skipped
	Booked           int             `json:"booked"`
	Skipped          int             `json:"skipped"`
	Running          int             `json:"running"`
	AwaitingDecision []ExportOutcome `json:"awaitingDecision"`
}

// ---- Flow ----

type TreasuryExportAgreementFlow struct {
	dex.FlowDefaults
	takings TakingsService
	ledger  LedgerService
}

func NewTreasuryExportAgreementFlow(t TakingsService, l LedgerService) *TreasuryExportAgreementFlow {
	return &TreasuryExportAgreementFlow{takings: t, ledger: l}
}

func (f *TreasuryExportAgreementFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openAgreement{}),
		dex.DefineStep(awaitExportSlot{}),
		dex.DefineStep(sumTakings{takings: f.takings}),
		dex.DefineStep(bookExportInLedger{ledger: f.ledger}),
		dex.DefineStep(recordExportFailure{}),
		dex.DefineStep(awaitOperatorDecision{}),
	}
}

func (*TreasuryExportAgreementFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{TotalExports, NextExportNumber, ExportOutcomes},
		Channels:   []dex.ChannelDef{TriggerExportNow, SkipNextExport, OperatorDecisions},
	}
}

func (f *TreasuryExportAgreementFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RequestExportNow, nil),
		dex.DefineRPC(f.RequestSkipNextExport, nil),
		dex.DefineRPC(f.RequestFailedExportRetry, &dex.RPCOptions{
			IsTransactional: true,
		}),
		dex.DefineRPC(f.RequestFailedExportSkip, &dex.RPCOptions{
			IsTransactional: true,
		}),
		dex.DefineRPC(f.GetAgreementState, &dex.RPCOptions{
			LoadAttributeMaps: []dex.AttributeDef{ExportOutcomes},
		}),
	}
}

func key(n int) string { return fmt.Sprintf("%d", n) }

// reference is the ledger reference: stable for the agreement and export number.
func reference(flowID string, n int) string { return fmt.Sprintf("%s/export-%d", flowID, n) }

// ---- RPCs ----

func (*TreasuryExportAgreementFlow) schedulerOpen(ctx dex.Context) error {
	next, err := NextExportNumber.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return nil // the agreement is still opening; the request waits in its queue
	}
	if err != nil {
		return err
	}
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return err
	}
	if next > total {
		return errors.New("every export slot of this agreement is already used")
	}
	return nil
}

// RequestExportNow makes the next export happen now.
func (f *TreasuryExportAgreementFlow) RequestExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := f.schedulerOpen(ctx); err != nil {
		return nil, err
	}
	if err := TriggerExportNow.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// RequestSkipNextExport skips the next export.
func (f *TreasuryExportAgreementFlow) RequestSkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := f.schedulerOpen(ctx); err != nil {
		return nil, err
	}
	if err := SkipNextExport.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func decide(ctx dex.Context, number int, retry bool) (*dex.RPCResult[dex.None], error) {
	out, err := ExportOutcomes.Get(ctx, key(number))
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) || (err == nil && out.Status != StatusFailed) {
		return nil, fmt.Errorf("export %d is not waiting for a decision", number)
	}
	if err != nil {
		return nil, err
	}
	out.Status = StatusSkipRequested
	if retry {
		out.Status = StatusRetryRequested
	}
	if err := ExportOutcomes.Set(ctx, key(number), out); err != nil {
		return nil, err
	}
	if err := OperatorDecisions.Publish(ctx, key(number), OperatorDecision{Retry: retry}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// RequestFailedExportRetry retries one failed export. Invoke with the
// outcome instance loaded (see DecideOptions).
func (*TreasuryExportAgreementFlow) RequestFailedExportRetry(ctx dex.Context, number int) (*dex.RPCResult[dex.None], error) {
	return decide(ctx, number, true)
}

// RequestFailedExportSkip skips one failed export.
func (*TreasuryExportAgreementFlow) RequestFailedExportSkip(ctx dex.Context, number int) (*dex.RPCResult[dex.None], error) {
	return decide(ctx, number, false)
}

// DecideOptions loads and locks the outcome of the export being decided.
func DecideOptions(number int) dex.RPCInvokeOptions {
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(ExportOutcomes, key(number))},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{ExportOutcomes.Load(key(number))},
	}
}

// GetAgreementState reports progress and the failed exports awaiting a decision.
func (*TreasuryExportAgreementFlow) GetAgreementState(ctx dex.Context, _ dex.None) (*dex.RPCResult[AgreementState], error) {
	var st AgreementState
	var nf *dex.AttributeNotFoundError
	total, err := TotalExports.Get(ctx)
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	next, err := NextExportNumber.Get(ctx)
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	st.TotalExports = total
	if next >= 1 && next <= total {
		st.NextScheduled = next
	}
	st.AwaitingDecision = []ExportOutcome{}
	for i := 1; i <= total; i++ {
		out, err := ExportOutcomes.Get(ctx, key(i))
		if errors.As(err, &nf) {
			continue
		}
		if err != nil {
			return nil, err
		}
		switch out.Status {
		case StatusBooked:
			st.Booked++
		case StatusSkipped, StatusSkippedAfterErr:
			st.Skipped++
		case StatusFailed:
			st.AwaitingDecision = append(st.AwaitingDecision, out)
		default:
			st.Running++
		}
	}
	st.Done = st.Booked + st.Skipped
	return &dex.RPCResult[AgreementState]{Output: st}, nil
}

// ---- Steps ----

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Record the agreement size and start the 6-hour rhythm."
type openAgreement struct {
	dex.StepDefaultsNoWaitFor[AgreementInput]
}

func (openAgreement) Execute(ctx dex.Context, in AgreementInput) (*dex.StepDecision, error) {
	if in.TotalExports < 1 {
		return dex.ForceFail("an agreement needs at least one export"), nil
	}
	if err := TotalExports.Set(ctx, in.TotalExports); err != nil {
		return nil, err
	}
	if err := NextExportNumber.Set(ctx, 1); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitExportSlot{}, ScheduleSlot{Number: 1}), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait 6 hours or an operator request, then start or skip the export and restart the rhythm."
type awaitExportSlot struct {
	dex.StepDefaults
}

func (awaitExportSlot) WaitFor(_ dex.Context, _ ScheduleSlot) (*dex.Wait, error) {
	return dex.AnyOf(
		TriggerExportNow.ForOne(),
		SkipNextExport.ForOne(),
		dex.Timer(ExportInterval),
	), nil
}

func (awaitExportSlot) GetStepOptions() *dex.StepOptions {
	// Execute only writes small state and fans out.
	return &dex.StepOptions{}
}

func (awaitExportSlot) Execute(ctx dex.Context, slot ScheduleSlot) (*dex.StepDecision, error) {
	skip := false
	if !ctx.HasTimerFired() {
		triggers, err := TriggerExportNow.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		skip = len(triggers) == 0
	}
	total, err := TotalExports.Get(ctx)
	if err != nil {
		return nil, err
	}
	last := slot.Number >= total
	if err := NextExportNumber.Set(ctx, slot.Number+1); err != nil {
		return nil, err
	}
	next := ScheduleSlot{Number: slot.Number + 1, LastRanNumber: slot.LastRanNumber}

	if skip {
		if err := ExportOutcomes.Set(ctx, key(slot.Number), ExportOutcome{Number: slot.Number, Status: StatusSkipped}); err != nil {
			return nil, err
		}
		if last {
			// Open failed exports of earlier slots keep the agreement open.
			return dex.GracefulComplete("all exports done"), nil
		}
		return dex.GoTo(awaitExportSlot{}, next), nil
	}
	if err := ExportOutcomes.Set(ctx, key(slot.Number), ExportOutcome{
		Number: slot.Number, Status: StatusRunning, Reference: reference(ctx.FlowID(), slot.Number),
	}); err != nil {
		return nil, err
	}
	next.LastRanNumber = slot.Number
	req := ExportRequest{Number: slot.Number, SinceNumber: slot.LastRanNumber}
	if last {
		return dex.GoTo(sumTakings{}, req), nil
	}
	// The export runs in its own branch: its duration never delays the next slot.
	return dex.GoToMany(
		dex.MovementOf(sumTakings{}, req),
		dex.MovementOf(awaitExportSlot{}, next),
	), nil
}

func exportOptions(timeout time.Duration) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: timeout,
		HeartbeatTimeout:     timeout,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    3,
			TotalDuration:      3*timeout + 10*time.Minute,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordExportFailure{}, nil),
	}
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Sum the meter takings since the previous export."
type sumTakings struct {
	dex.StepDefaultsNoWaitFor[ExportRequest]
	takings TakingsService
}

func (sumTakings) GetStepOptions() *dex.StepOptions { return exportOptions(ExportDuration) }

func (s sumTakings) Execute(ctx dex.Context, req ExportRequest) (*dex.StepDecision, error) {
	cents, err := s.takings.SumTakingsSince(ctx, req.SinceNumber, req.Number)
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	req.Cents = cents
	return dex.GoTo(bookExportInLedger{}, req), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Book the summed takings in the treasury ledger under the export's stable reference."
type bookExportInLedger struct {
	dex.StepDefaultsNoWaitFor[ExportRequest]
	ledger LedgerService
}

func (bookExportInLedger) GetStepOptions() *dex.StepOptions { return exportOptions(5 * time.Minute) }

func (b bookExportInLedger) Execute(ctx dex.Context, req ExportRequest) (*dex.StepDecision, error) {
	ref := reference(ctx.FlowID(), req.Number)
	if err := b.ledger.Book(ctx, ref, req.Cents); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := ExportOutcomes.Set(ctx, key(req.Number), ExportOutcome{
		Number: req.Number, Status: StatusBooked, Reference: ref, Cents: req.Cents,
	}); err != nil {
		return nil, err
	}
	// The completion of this branch waits for any other open export.
	return dex.GracefulComplete(ref), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record which export failed and why so the on-call operator can see it."
type recordExportFailure struct {
	dex.StepDefaultsNoWaitFor[ExportRequest]
}

func (recordExportFailure) Execute(ctx dex.Context, req ExportRequest) (*dex.StepDecision, error) {
	reason := "export failed after 3 tries"
	if f := ctx.RecoveryError(); f != nil {
		reason = f.Detail
	}
	if err := ExportOutcomes.Set(ctx, key(req.Number), ExportOutcome{
		Number: req.Number, Status: StatusFailed, Reference: reference(ctx.FlowID(), req.Number),
		Cents: req.Cents, Failure: reason,
	}); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitOperatorDecision{}, req), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Wait for the operator to retry or skip this failed export, then act on that decision."
type awaitOperatorDecision struct {
	dex.StepDefaults
}

func (awaitOperatorDecision) WaitFor(_ dex.Context, req ExportRequest) (*dex.Wait, error) {
	return dex.Until(OperatorDecisions.ForOne(key(req.Number))), nil
}

func (awaitOperatorDecision) Execute(ctx dex.Context, req ExportRequest) (*dex.StepDecision, error) {
	decisions, err := OperatorDecisions.GetConditionResults(ctx, key(req.Number))
	if err != nil {
		return nil, err
	}
	out := ExportOutcome{Number: req.Number, Reference: reference(ctx.FlowID(), req.Number), Cents: req.Cents}
	if decisions[0].Retry {
		out.Status = StatusRunning
		if err := ExportOutcomes.Set(ctx, key(req.Number), out); err != nil {
			return nil, err
		}
		req.Cents = 0
		return dex.GoTo(sumTakings{}, req), nil
	}
	out.Status = StatusSkippedAfterErr
	if err := ExportOutcomes.Set(ctx, key(req.Number), out); err != nil {
		return nil, err
	}
	return dex.GracefulComplete("skipped " + key(req.Number)), nil
}
