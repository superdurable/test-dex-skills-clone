package agreement

import (
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const interval = 6 * time.Hour

var (
	State        = dex.DefineAttribute[AgreementState]("agreement-state")
	scheduleWake = dex.DefineChannel[int]("schedule-wake")
)

type StartInput struct {
	ExportCount int `json:"export_count"`
}

type Export struct {
	Number int    `json:"export_number"`
	Round  int    `json:"round"`
	Amount *int64 `json:"amount_cents,omitempty"`
}

type Failure struct {
	Export
	Reason string `json:"reason"`
}

type ScheduleCommand struct {
	Number int  `json:"export_number"`
	Skip   bool `json:"skip"`
}

type ScheduledAction struct {
	ScheduleCommand
	At time.Time `json:"accepted_at"`
}

type RecoveryCommand struct {
	Number int  `json:"export_number"`
	Round  int  `json:"round"`
	Skip   bool `json:"skip"`
}

type AgreementState struct {
	StartedAt   time.Time        `json:"started_at"`
	ExportCount int              `json:"export_count"`
	Dispatched  int              `json:"dispatched"`
	Done        int              `json:"done"`
	Booked      int              `json:"booked"`
	Skipped     int              `json:"skipped"`
	NextDue     *time.Time       `json:"next_due,omitempty"`
	Pending     *ScheduledAction `json:"pending_action,omitempty"`
	Failures    map[int]Failure  `json:"failed_exports"`
}

type ParkingSyncAgreement struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *ParkingSyncAgreement {
	return &ParkingSyncAgreement{services: services}
}

func (flow *ParkingSyncAgreement) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openAgreement{}),
		dex.DefineStep(scheduleExport{}),
		dex.DefineStep(collectTakings{services: flow.services}),
		dex.DefineStep(bookTakings{services: flow.services}),
		dex.DefineStep(recordResolution{}),
		dex.DefineStep(recordFailure{}),
	}
}

func (*ParkingSyncAgreement) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{State},
		Channels:   []dex.ChannelDef{scheduleWake},
	}
}

func (flow *ParkingSyncAgreement) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.ChangeNextExport, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(State)},
		}),
		dex.DefineRPC(flow.ResolveFailedExport, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(State)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ParkingSyncAgreement) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:agreement-state value-type:json editable:false description:"Export progress and unresolved failures"
func (*ParkingSyncAgreement) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := State.Get(ctx)
	var missing *dex.AttributeNotFoundError
	if errors.As(err, &missing) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"agreement-state": nil}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"agreement-state": state}}, nil
}

func (*ParkingSyncAgreement) ChangeNextExport(ctx dex.Context, cmd ScheduleCommand) (*dex.RPCResult[ScheduledAction], error) {
	state, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.NextDue == nil || cmd.Number != state.Dispatched+1 {
		return nil, fmt.Errorf("export %d is no longer the next export", cmd.Number)
	}
	if state.Pending != nil {
		return nil, fmt.Errorf("export %d already has an accepted command", cmd.Number)
	}
	at := time.Now().UTC()
	if !at.Before(*state.NextDue) {
		return nil, fmt.Errorf("export %d is already due", cmd.Number)
	}
	action := ScheduledAction{ScheduleCommand: cmd, At: at}
	state.Pending = &action
	if err := State.Set(ctx, state); err != nil {
		return nil, err
	}
	if err := scheduleWake.Publish(ctx, cmd.Number); err != nil {
		return nil, err
	}
	return &dex.RPCResult[ScheduledAction]{Output: action}, nil
}

func (*ParkingSyncAgreement) ResolveFailedExport(ctx dex.Context, cmd RecoveryCommand) (*dex.RPCResult[RecoveryCommand], error) {
	state, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	failure, ok := state.Failures[cmd.Number]
	if !ok || cmd.Round != failure.Round {
		return nil, fmt.Errorf("export %d round %d is no longer waiting for a decision", cmd.Number, cmd.Round)
	}
	delete(state.Failures, cmd.Number)
	result := &dex.RPCResult[RecoveryCommand]{Output: cmd}
	if cmd.Skip {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(recordResolution{}, resolution{Number: cmd.Number, Skipped: true})}
	} else {
		export := failure.Export
		export.Round++
		if export.Amount == nil {
			result.NextSteps = []dex.StepMovement{dex.MovementOf(collectTakings{}, export)}
		} else {
			result.NextSteps = []dex.StepMovement{dex.MovementOf(bookTakings{}, export)}
		}
	}
	if err := State.Set(ctx, state); err != nil {
		return nil, err
	}
	return result, nil
}

// dex:group group-id:scheduling group-label:"Schedule exports"
// dex:explanation text:"Anchor the first export to the agreement start."
type openAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (openAgreement) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (openAgreement) Execute(ctx dex.Context, input StartInput) (*dex.StepDecision, error) {
	if input.ExportCount < 1 {
		return dex.ForceFail("export_count must be positive"), nil
	}
	start := ctx.FlowStartedAt().UTC()
	due := start.Add(interval)
	if err := State.Set(ctx, AgreementState{
		StartedAt: start, ExportCount: input.ExportCount, NextDue: &due,
		Failures: make(map[int]Failure),
	}); err != nil {
		return nil, err
	}
	return dex.GoTo(scheduleExport{}, due), nil
}

// dex:group group-id:scheduling group-label:"Schedule exports"
// dex:explanation text:"Wait until the next deadline or an operator command and dispatch the numbered export."
type scheduleExport struct {
	dex.StepDefaults
}

func (scheduleExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (scheduleExport) WaitFor(_ dex.Context, due time.Time) (*dex.Wait, error) {
	return dex.AnyOf(dex.Timer(max(0, time.Until(due)), dex.WithConditionID("export-due")), scheduleWake.ForOne()), nil
}

func (scheduleExport) Execute(ctx dex.Context, due time.Time) (*dex.StepDecision, error) {
	state, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	// If a Timer won while an admitted command was committing, its wake message
	// may still be queued. Only the committed Pending action can alter a slot.
	if state.Pending == nil && !ctx.HasTimerFired() {
		return dex.GoTo(scheduleExport{}, due), nil
	}
	skip := false
	anchor := due
	if action := state.Pending; action != nil {
		skip = action.Skip
		anchor = action.At
		state.Pending = nil
	}
	state.Dispatched++
	export := Export{Number: state.Dispatched, Round: 1}
	next := anchor.Add(interval)
	if state.Dispatched < state.ExportCount {
		state.NextDue = &next
	} else {
		state.NextDue = nil
	}
	if skip {
		state.Done++
		state.Skipped++
	}
	if err := State.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.Done == state.ExportCount {
		return dex.GracefulComplete(nil), nil
	}
	if state.NextDue == nil {
		if skip {
			return dex.DeadEnd(), nil
		}
		return dex.GoTo(collectTakings{}, export), nil
	}
	if skip {
		return dex.GoTo(scheduleExport{}, next), nil
	}
	return dex.GoToMany(dex.MovementOf(scheduleExport{}, next), dex.MovementOf(collectTakings{}, export)), nil
}

// dex:group group-id:booking group-label:"Book takings"
// dex:explanation text:"Read and freeze the meter takings for this export number."
type collectTakings struct {
	dex.StepDefaultsNoWaitFor[Export]
	services *Services
}

func (collectTakings) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordFailure{}, nil),
	}
}

func (step collectTakings) Execute(ctx dex.Context, export Export) (*dex.StepDecision, error) {
	amount, err := step.services.takings(ctx, ctx.FlowID(), export.Number)
	if err != nil {
		return nil, err
	}
	export.Amount = &amount
	return dex.GoTo(bookTakings{}, export), nil
}

// dex:group group-id:booking group-label:"Book takings"
// dex:explanation text:"Book the frozen takings with a stable reference and retry failed calls up to three attempts."
type bookTakings struct {
	dex.StepDefaultsNoWaitFor[Export]
	services *Services
}

func (bookTakings) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: bookingTimeout + time.Minute,
		HeartbeatTimeout:     bookingTimeout + time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, TotalDuration: 7 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordFailure{}, nil),
	}
}

type resolution struct {
	Number    int    `json:"export_number"`
	BookingID string `json:"booking_id,omitempty"`
	Skipped   bool   `json:"skipped,omitempty"`
}

func (step bookTakings) Execute(ctx dex.Context, export Export) (*dex.StepDecision, error) {
	bookingID, err := step.services.book(ctx, ctx.FlowID(), export)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(recordResolution{}, resolution{Number: export.Number, BookingID: bookingID}), nil
}

// dex:group group-id:booking group-label:"Book takings"
// dex:explanation text:"Record a successful booking or an operator skip and close the agreement when all exports are resolved."
type recordResolution struct {
	dex.StepDefaultsNoWaitFor[resolution]
}

func (recordResolution) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (recordResolution) Execute(ctx dex.Context, receipt resolution) (*dex.StepDecision, error) {
	state, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Done++
	if receipt.Skipped {
		state.Skipped++
	} else {
		state.Booked++
	}
	if err := State.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.Done == state.ExportCount {
		return dex.GracefulComplete(nil), nil
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:booking group-label:"Book takings"
// dex:explanation text:"Make an exhausted export and its failure reason available for an operator decision."
type recordFailure struct {
	dex.StepDefaultsNoWaitFor[Export]
}

func (recordFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(State)}}
}

func (recordFailure) Execute(ctx dex.Context, export Export) (*dex.StepDecision, error) {
	state, err := State.Get(ctx)
	if err != nil {
		return nil, err
	}
	failure := ctx.RecoveryError()
	reason := failure.Detail
	if reason == "" {
		reason = failure.ErrorType
	}
	state.Failures[export.Number] = Failure{Export: export, Reason: reason}
	if err := State.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}
