// Package parkingsync is the Dex process that exports parking-meter takings to the
// city treasury ledger on a fixed 6-hour rhythm.
package parkingsync

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

// ExportInterval is the rhythm of the exports.
const ExportInterval = 6 * time.Hour

const (
	CommandExportNow = "export-now"
	CommandSkipNext  = "skip-next"

	DecisionRetry = "retry"
	DecisionSkip  = "skip"

	OutcomeBooked  = "booked"
	OutcomeSkipped = "skipped"
)

// AgreementState is the durable progress of one sync agreement.
type AgreementState struct {
	AgreementID string `json:"agreementId"`
	Total       int    `json:"total"`
	// NextExport is the number of the next export that is not yet launched or skipped.
	NextExport int `json:"nextExport"`
	// PendingCommands counts operator commands accepted but not yet applied to an export.
	PendingCommands int `json:"pendingCommands"`
	// Resolved = Booked + Skipped; the agreement ends when Resolved == Total.
	Resolved int `json:"resolved"`
	Booked   int `json:"booked"`
	Skipped  int `json:"skipped"`
}

// FailedExport is an export the ledger still rejected after 3 tries.
type FailedExport struct {
	Export int    `json:"export"`
	Reason string `json:"reason"`
	// Decided is set once an operator decision for this failure was accepted.
	Decided string `json:"decided,omitempty"`
}

// AgreementView is what operators read.
type AgreementView struct {
	AgreementState
	ExportsDone   int            `json:"exportsDone"`
	FailedWaiting []FailedExport `json:"failedWaiting"`
}

type StartInput struct {
	Export int `json:"export"`
}

type exportInput struct {
	Export int `json:"export"`
}

type resolvedInput struct {
	Export    int    `json:"export"`
	Outcome   string `json:"outcome"`
	BookingID string `json:"bookingId,omitempty"`
}

type DecisionRequest struct {
	Export   int    `json:"export"`
	Decision string `json:"decision"`
}

var (
	State           = dex.DefineAttribute[AgreementState]("agreement-state")
	FailedExports   = dex.DefineAttributeMap[FailedExport]("failed-exports")
	OperatorCommand = dex.DefineChannel[string]("operator-commands")
	FailureDecision = dex.DefineChannelMap[string]("failure-decisions")
)

// Ledger is the external booking system (the provided test service).
type Ledger interface {
	Takings(ctx context.Context, agreementID string, export int) (int64, error)
	Book(ctx context.Context, reference, agreementID string, export int, amountCents int64) (string, error)
}

type ParkingSyncFlow struct {
	dex.FlowDefaults
	ledger Ledger
}

func NewParkingSyncFlow(ledger Ledger) *ParkingSyncFlow { return &ParkingSyncFlow{ledger: ledger} }

func (flow *ParkingSyncFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(scheduleExport{}),
		dex.DefineStep(runExport{ledger: flow.ledger}),
		dex.DefineStep(recordFailedExport{}),
		dex.DefineStep(awaitOperatorDecision{}),
		dex.DefineStep(recordResolved{}),
	}
}

func (*ParkingSyncFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{State, FailedExports},
		Channels:   []dex.ChannelDef{OperatorCommand, FailureDecision},
	}
}

func (flow *ParkingSyncFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.RequestExportNow, &dex.RPCOptions{
			IsTransactional: true,
			LockWait:        ptr.Any(20 * time.Second),
			LockAttributes:  []dex.AttributeLock{dex.LockAttribute(State)},
		}),
		dex.DefineRPC(flow.RequestSkipNextExport, &dex.RPCOptions{
			IsTransactional: true,
			LockWait:        ptr.Any(20 * time.Second),
			LockAttributes:  []dex.AttributeLock{dex.LockAttribute(State)},
		}),
		dex.DefineRPC(flow.DecideFailedExport, &dex.RPCOptions{IsTransactional: true, LockWait: ptr.Any(20 * time.Second)}),
		dex.DefineRPC(flow.GetAgreement, &dex.RPCOptions{
			LoadAttributeMaps: []dex.AttributeDef{FailedExports},
		}),
	}
}

func admitCommand(ctx dex.Context, command string) error {
	st, err := State.Get(ctx)
	if err != nil {
		return err
	}
	if st.NextExport+st.PendingCommands > st.Total {
		return errors.New("no exports left in this agreement")
	}
	st.PendingCommands++
	if err := State.Set(ctx, st); err != nil {
		return err
	}
	return OperatorCommand.Publish(ctx, command)
}

// RequestExportNow makes the next export happen right now.
func (*ParkingSyncFlow) RequestExportNow(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := admitCommand(ctx, CommandExportNow); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// RequestSkipNextExport skips the next export.
func (*ParkingSyncFlow) RequestSkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := admitCommand(ctx, CommandSkipNext); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// DecideFailedExport records the operator's retry/skip decision for one failed export.
// The caller must lock and load the FailedExports instance (see DecideOptions).
func (*ParkingSyncFlow) DecideFailedExport(ctx dex.Context, req DecisionRequest) (*dex.RPCResult[dex.None], error) {
	if req.Decision != DecisionRetry && req.Decision != DecisionSkip {
		return nil, fmt.Errorf("decision must be %q or %q", DecisionRetry, DecisionSkip)
	}
	key := strconv.Itoa(req.Export)
	rec, err := FailedExports.Get(ctx, key)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, fmt.Errorf("export %d is not waiting for a decision", req.Export)
	}
	if err != nil {
		return nil, err
	}
	if rec.Decided != "" {
		return nil, fmt.Errorf("export %d was already decided: %s", req.Export, rec.Decided)
	}
	rec.Decided = req.Decision
	if err := FailedExports.Set(ctx, key, rec); err != nil {
		return nil, err
	}
	if err := FailureDecision.Publish(ctx, key, req.Decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// DecideOptions are the per-call lock and load for DecideFailedExport.
func DecideOptions(export int) dex.RPCInvokeOptions {
	key := strconv.Itoa(export)
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(FailedExports, key)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{FailedExports.Load(key)},
	}
}

// GetAgreement returns progress and the failed exports waiting for a decision.
func (*ParkingSyncFlow) GetAgreement(ctx dex.Context, _ dex.None) (*dex.RPCResult[AgreementView], error) {
	st, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	view := AgreementView{AgreementState: st, ExportsDone: st.Resolved, FailedWaiting: []FailedExport{}}
	for _, key := range FailedExports.AllInstanceKeys(ctx) {
		rec, err := FailedExports.Get(ctx, key)
		if err != nil {
			return nil, err
		}
		view.FailedWaiting = append(view.FailedWaiting, rec)
	}
	return &dex.RPCResult[AgreementView]{Output: view}, nil
}

// ---- Steps ----

// scheduleExport waits for the next export slot: 6 hours, or an operator command.
// Whatever fires counts as export N and the 6-hour wait restarts for export N+1.
// dex:group group-id:scheduling group-label:"Scheduling"
// dex:explanation text:"Waits 6 hours or an operator command, then launches or skips the next export and restarts the rhythm."
type scheduleExport struct {
	dex.StepDefaults
}

func (scheduleExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (scheduleExport) WaitFor(_ dex.Context, _ StartInput) (*dex.Wait, error) {
	return dex.AnyOf(dex.Timer(ExportInterval), OperatorCommand.ForOne()), nil
}

func (scheduleExport) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	st, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	skip := false
	if !ctx.HasTimerFired() {
		cmds, err := OperatorCommand.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		if len(cmds) == 0 {
			return nil, errors.New("schedule woke without timer or command")
		}
		st.PendingCommands--
		skip = cmds[0] == CommandSkipNext
	}
	n := in.Export
	st.NextExport = n + 1
	if err := State.Set(ctx, st); err != nil {
		return nil, err
	}
	var work dex.StepMovement
	if skip {
		work = dex.MovementOf(recordResolved{}, resolvedInput{Export: n, Outcome: OutcomeSkipped})
	} else {
		work = dex.MovementOf(runExport{}, exportInput{Export: n})
	}
	if n >= st.Total {
		return dex.GoToMany(work), nil
	}
	return dex.GoToMany(work, dex.MovementOf(scheduleExport{}, StartInput{Export: n + 1})), nil
}

// runExport sums the takings of one export and books them in the ledger.
// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Reads the takings of one export and books them in the treasury ledger under a fixed reference."
type runExport struct {
	dex.StepDefaultsNoWaitFor[exportInput]
	ledger Ledger
}

func (runExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 3 * time.Hour,
		HeartbeatTimeout:     3 * time.Hour,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    10 * time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    3,
			TotalDuration:      24 * time.Hour,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordFailedExport{}, nil),
	}
}

func (step runExport) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	st, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	amount, err := step.ledger.Takings(ctx, st.AgreementID, in.Export)
	if err != nil {
		return nil, err
	}
	// The reference depends only on agreement and export number, so retries,
	// overlapping attempts and operator retries book the export exactly once.
	reference := fmt.Sprintf("%s/export-%d", st.AgreementID, in.Export)
	bookingID, err := step.ledger.Book(ctx, reference, st.AgreementID, in.Export, amount)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordResolved{}, resolvedInput{Export: in.Export, Outcome: OutcomeBooked, BookingID: bookingID}), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Records which export failed and why so the on-call operator can see it."
type recordFailedExport struct {
	dex.StepDefaultsNoWaitFor[exportInput]
}

func (recordFailedExport) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	reason := "unknown failure"
	if info := ctx.RecoveryError(); info != nil && info.Detail != "" {
		reason = info.Detail
	}
	rec := FailedExport{Export: in.Export, Reason: reason}
	if err := FailedExports.Set(ctx, strconv.Itoa(in.Export), rec); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitOperatorDecision{}, in), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Waits for the operator to retry or skip one failed export."
type awaitOperatorDecision struct {
	dex.StepDefaults
}

func (awaitOperatorDecision) WaitFor(_ dex.Context, in exportInput) (*dex.Wait, error) {
	return dex.Until(FailureDecision.ForOne(strconv.Itoa(in.Export))), nil
}

func (awaitOperatorDecision) Execute(ctx dex.Context, in exportInput) (*dex.StepDecision, error) {
	key := strconv.Itoa(in.Export)
	res, err := FailureDecision.GetConditionResults(ctx, key)
	if err != nil {
		return nil, err
	}
	if len(res) == 0 {
		return nil, errors.New("no decision received")
	}
	if err := FailedExports.Delete(ctx, key); err != nil {
		return nil, err
	}
	if res[0] == DecisionRetry {
		return dex.GoTo(runExport{}, in), nil
	}
	return dex.GoTo(recordResolved{}, resolvedInput{Export: in.Export, Outcome: OutcomeSkipped}), nil
}

// recordResolved counts one export as done and closes the agreement after the last one.
// dex:group group-id:completion group-label:"Completion"
// dex:explanation text:"Counts an export as booked or skipped and completes the agreement once every export is resolved."
type recordResolved struct {
	dex.StepDefaultsNoWaitFor[resolvedInput]
}

func (recordResolved) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (recordResolved) Execute(ctx dex.Context, in resolvedInput) (*dex.StepDecision, error) {
	st, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	st.Resolved++
	if in.Outcome == OutcomeBooked {
		st.Booked++
	} else {
		st.Skipped++
	}
	if err := State.Set(ctx, st); err != nil {
		return nil, err
	}
	if st.Resolved >= st.Total {
		return dex.GracefulComplete(fmt.Sprintf("%d booked, %d skipped", st.Booked, st.Skipped)), nil
	}
	return dex.DeadEnd(), nil
}

var _ dex.Flow = (*ParkingSyncFlow)(nil)
