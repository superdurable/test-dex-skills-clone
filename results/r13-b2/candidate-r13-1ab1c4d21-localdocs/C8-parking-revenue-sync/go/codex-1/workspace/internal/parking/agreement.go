package parking

import (
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const exportInterval = 6 * time.Hour

var Agreement = dex.DefineAttribute[AgreementState]("agreement")

type AgreementState struct {
	ID          string          `json:"agreement_id"`
	Total       int             `json:"total"`
	Claimed     int             `json:"claimed"`
	Booked      int             `json:"booked"`
	Skipped     int             `json:"skipped"`
	StartedAt   time.Time       `json:"started_at,omitzero"`
	NextDueAt   time.Time       `json:"next_due_at,omitzero"`
	CompletedAt time.Time       `json:"completed_at,omitzero"`
	Failures    map[int]Failure `json:"pending_failures"`
}

type Failure struct {
	Round       int    `json:"round"`
	Reason      string `json:"reason"`
	AmountCents *int64 `json:"amount_cents,omitempty"`
}

func (s AgreementState) Done() int {
	return s.Booked + s.Skipped
}

// claim consumes the next slot and anchors the following slot to at.
func (s *AgreementState) claim(at time.Time) exportJob {
	s.Claimed++
	s.NextDueAt = time.Time{}
	if s.Claimed < s.Total {
		s.NextDueAt = at.Add(exportInterval)
	}
	return exportJob{Number: s.Claimed, Round: 1}
}

type StartInput struct {
	Exports int `json:"exports"`
}

type exportJob struct {
	Number      int    `json:"number"`
	Round       int    `json:"round"`
	AmountCents *int64 `json:"amount_cents,omitempty"`
}

type slot struct {
	Number int       `json:"number"`
	DueAt  time.Time `json:"due_at"`
}

func (s AgreementState) nextSlot() slot {
	return slot{Number: s.Claimed + 1, DueAt: s.NextDueAt}
}

type ParkingAgreement struct {
	dex.FlowDefaults
	services *Services
}

func NewAgreement(services *Services) *ParkingAgreement {
	return &ParkingAgreement{services: services}
}

func (flow *ParkingAgreement) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartAgreement{}),
		dex.DefineStep(WaitForExport{}),
		dex.DefineStep(ReadTakings{services: flow.services}),
		dex.DefineStep(BookExport{services: flow.services}),
		dex.DefineStep(RecordBooking{}),
		dex.DefineStep(RecordFailure{}),
		dex.DefineStep(CompleteAgreement{}),
	}
}

func (*ParkingAgreement) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{Agreement}}
}

func (flow *ParkingAgreement) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.OverrideNext, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)},
		}),
		dex.DefineRPC(flow.ResolveFailed, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ParkingAgreement) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:agreement value-type:json editable:false description:"Agreement progress and pending failures"
func (*ParkingAgreement) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"agreement": state}}, nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Anchor the first export to the Dex run start."
type StartAgreement struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (StartAgreement) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)}}
}

func (StartAgreement) Execute(ctx dex.Context, input StartInput) (*dex.StepDecision, error) {
	if input.Exports < 1 {
		return dex.ForceFail("export count must be positive"), nil
	}
	startedAt := ctx.FlowStartedAt().UTC()
	state := AgreementState{
		ID: ctx.FlowID(), Total: input.Exports, StartedAt: startedAt,
		NextDueAt: startedAt.Add(exportInterval),
		Failures:  make(map[int]Failure),
	}
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(WaitForExport{}, state.nextSlot()), nil
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the slot deadline, then dispatch the export and arm the next slot."
type WaitForExport struct{ dex.StepDefaults }

func (WaitForExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)}}
}

func (WaitForExport) WaitFor(_ dex.Context, next slot) (*dex.Wait, error) {
	return dex.Until(dex.Timer(max(0, time.Until(next.DueAt)))), nil
}

func (WaitForExport) Execute(ctx dex.Context, next slot) (*dex.StepDecision, error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	if next.Number != state.Claimed+1 || !next.DueAt.Equal(state.NextDueAt) {
		return dex.DeadEnd(), nil
	}
	job := state.claim(next.DueAt)
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.NextDueAt.IsZero() {
		return dex.GoTo(ReadTakings{}, job), nil
	}
	return dex.GoToMany(
		dex.MovementOf(ReadTakings{}, job),
		dex.MovementOf(WaitForExport{}, state.nextSlot()),
	), nil
}

type OverrideInput struct {
	Skip bool `json:"skip"`
}

func (*ParkingAgreement) OverrideNext(ctx dex.Context, input OverrideInput) (*dex.RPCResult[int], error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.StartedAt.IsZero() {
		return nil, fmt.Errorf("agreement is still initializing")
	}
	if state.Claimed == state.Total {
		return nil, fmt.Errorf("every export slot has already been claimed")
	}
	job := state.claim(time.Now().UTC())
	result := &dex.RPCResult[int]{Output: job.Number}
	if input.Skip {
		state.Skipped++
		if state.Done() == state.Total {
			result.NextSteps = append(result.NextSteps, dex.MovementOf(CompleteAgreement{}, nil))
		}
	} else {
		result.NextSteps = append(result.NextSteps, dex.MovementOf(ReadTakings{}, job))
	}
	if !state.NextDueAt.IsZero() {
		result.NextSteps = append(result.NextSteps, dex.MovementOf(WaitForExport{}, state.nextSlot()))
	}
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	return result.CancelSteps(WaitForExport{}), nil
}

type ResolveInput struct {
	ExportNumber int  `json:"export_number"`
	Round        int  `json:"round"`
	Skip         bool `json:"skip"`
}

func (*ParkingAgreement) ResolveFailed(ctx dex.Context, input ResolveInput) (*dex.RPCResult[int], error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	failure, pending := state.Failures[input.ExportNumber]
	if !pending || failure.Round != input.Round {
		return nil, fmt.Errorf("export %d round %d is not awaiting a decision", input.ExportNumber, input.Round)
	}
	delete(state.Failures, input.ExportNumber)
	result := &dex.RPCResult[int]{Output: input.ExportNumber}
	switch {
	case input.Skip:
		state.Skipped++
		if state.Done() == state.Total {
			result.NextSteps = []dex.StepMovement{dex.MovementOf(CompleteAgreement{}, nil)}
		}
	case failure.AmountCents == nil:
		job := exportJob{Number: input.ExportNumber, Round: input.Round + 1}
		result.NextSteps = []dex.StepMovement{dex.MovementOf(ReadTakings{}, job)}
	default:
		job := exportJob{Number: input.ExportNumber, Round: input.Round + 1, AmountCents: failure.AmountCents}
		result.NextSteps = []dex.StepMovement{dex.MovementOf(BookExport{}, job)}
	}
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	return result, nil
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Read the meter takings for this numbered export period."
type ReadTakings struct {
	dex.StepDefaultsNoWaitFor[exportJob]
	services *Services
}

func (ReadTakings) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

func (step ReadTakings) Execute(ctx dex.Context, job exportJob) (*dex.StepDecision, error) {
	amount, err := step.services.takings(ctx, ctx.FlowID(), job.Number)
	if err != nil {
		return nil, err
	}
	job.AmountCents = &amount
	return dex.GoTo(BookExport{}, job), nil
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Submit the amount to the ledger with a stable reference for this export."
type BookExport struct {
	dex.StepDefaultsNoWaitFor[exportJob]
	services *Services
}

func (BookExport) GetStepOptions() *dex.StepOptions {
	const bookingTimeout = 2*time.Hour + time.Minute
	return &dex.StepOptions{
		ExecuteMethodTimeout: bookingTimeout,
		HeartbeatTimeout:     bookingTimeout,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, TotalDuration: 7 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordFailure{}, nil),
	}
}

type bookingReceipt struct {
	ExportNumber int    `json:"export_number"`
	BookingID    string `json:"booking_id"`
}

func (step BookExport) Execute(ctx dex.Context, job exportJob) (*dex.StepDecision, error) {
	id, err := step.services.book(ctx, ctx.FlowID(), job)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(RecordBooking{}, bookingReceipt{ExportNumber: job.Number, BookingID: id}), nil
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Count the successful booking as done and check whether this was the final outstanding export."
type RecordBooking struct {
	dex.StepDefaultsNoWaitFor[bookingReceipt]
}

func (RecordBooking) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)}}
}

func (RecordBooking) Execute(ctx dex.Context, _ bookingReceipt) (*dex.StepDecision, error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Booked++
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.Done() == state.Total {
		return dex.GoTo(CompleteAgreement{}, nil), nil
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:booking group-label:"Treasury booking"
// dex:explanation text:"Publish the exhausted export's reason in the durable operator status."
type RecordFailure struct {
	dex.StepDefaultsNoWaitFor[exportJob]
}

func (RecordFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)}}
}

func (RecordFailure) Execute(ctx dex.Context, job exportJob) (*dex.StepDecision, error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	reason := "export attempts exhausted"
	if failure := ctx.RecoveryError(); failure != nil && failure.Detail != "" {
		reason = failure.Detail
	}
	if state.Failures == nil {
		state.Failures = make(map[int]Failure)
	}
	state.Failures[job.Number] = Failure{Round: job.Round, Reason: reason, AmountCents: job.AmountCents}
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:finish group-label:"Completion"
// dex:explanation text:"Close the agreement after every export is booked or skipped."
type CompleteAgreement struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (CompleteAgreement) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(Agreement)}}
}

func (CompleteAgreement) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := Agreement.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.CompletedAt = time.Now().UTC()
	if err := Agreement.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(state), nil
}
