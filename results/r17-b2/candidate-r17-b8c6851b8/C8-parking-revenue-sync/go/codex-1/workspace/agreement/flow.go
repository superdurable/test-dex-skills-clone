package agreement

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const exportInterval = 6 * time.Hour

var progress = dex.DefineAttribute[agreementProgress]("agreement_progress", dex.WritesRequireLock())

type agreementProgress struct {
	Total    int             `json:"total"`
	Issued   int             `json:"issued"`
	Booked   int             `json:"booked"`
	Skipped  int             `json:"skipped"`
	NextDue  time.Time       `json:"next_due"`
	Failures map[int]failure `json:"failures,omitempty"`
}

func (p agreementProgress) nextDue(started time.Time) time.Time {
	if p.NextDue.IsZero() {
		return started.Add(exportInterval)
	}
	return p.NextDue
}

func (p agreementProgress) done() int {
	return p.Booked + p.Skipped
}

type export struct {
	Number      int    `json:"export_number"`
	AmountCents *int64 `json:"amount_cents,omitempty"`
	BookingID   string `json:"booking_id,omitempty"`
}

type failure struct {
	Export export `json:"export"`
	Reason string `json:"reason"`
}

type FailedExport struct {
	Number    int    `json:"export_number"`
	Reason    string `json:"reason"`
	Reference string `json:"reference"`
}

type Status struct {
	AgreementID        string         `json:"agreement_id"`
	Total              int            `json:"total"`
	Done               int            `json:"done"`
	Booked             int            `json:"booked"`
	Skipped            int            `json:"skipped"`
	InProgress         int            `json:"in_progress"`
	NextExport         int            `json:"next_export,omitempty"`
	NextDue            *time.Time     `json:"next_due,omitempty"`
	WaitingForDecision []FailedExport `json:"waiting_for_decision"`
	Completed          bool           `json:"completed"`
}

func (p agreementProgress) status(ctx dex.Context) Status {
	status := Status{
		AgreementID:        ctx.FlowID(),
		Total:              p.Total,
		Done:               p.done(),
		Booked:             p.Booked,
		Skipped:            p.Skipped,
		InProgress:         p.Issued - p.done() - len(p.Failures),
		WaitingForDecision: make([]FailedExport, 0, len(p.Failures)),
		Completed:          p.done() == p.Total,
	}
	if p.Issued < p.Total {
		due := p.nextDue(ctx.FlowStartedAt())
		status.NextExport = p.Issued + 1
		status.NextDue = &due
	}
	for number, failed := range p.Failures {
		status.WaitingForDecision = append(status.WaitingForDecision, FailedExport{
			Number:    number,
			Reason:    failed.Reason,
			Reference: bookingReference(ctx.FlowID(), number),
		})
	}
	sort.Slice(status.WaitingForDecision, func(i, j int) bool {
		return status.WaitingForDecision[i].Number < status.WaitingForDecision[j].Number
	})
	return status
}

type ParkingAgreementFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *ParkingAgreementFlow {
	return &ParkingAgreementFlow{services: services}
}

func (f *ParkingAgreementFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(ScheduleExport{}),
		dex.DefineStep(ReadTakings{services: f.services}),
		dex.DefineStep(BookTakings{services: f.services}),
		dex.DefineStep(RecordExportOutcome{}),
	}
}

func (*ParkingAgreementFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{progress}}
}

func (f *ParkingAgreementFlow) GetRPCs() []dex.RPCDef {
	write := &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(progress)}}
	return []dex.RPCDef{
		dex.DefineRPC(f.RunNextExport, write),
		dex.DefineRPC(f.SkipNextExport, write),
		dex.DefineRPC(f.RetryFailedExport, write),
		dex.DefineRPC(f.SkipFailedExport, write),
		dex.DefineRPC(f.GetStatus, nil),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (f *ParkingAgreementFlow) Start(ctx context.Context, client *dex.Client, id string, total int) (string, error) {
	if id == "" || total < 1 {
		return "", fmt.Errorf("start requires an agreement ID and a positive export count")
	}
	initial, err := dex.InitialAttribute(progress, agreementProgress{Total: total})
	if err != nil {
		return "", err
	}
	requestID := fmt.Sprintf("start/%d", total)
	return client.StartFlow(ctx, f, id, nil, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{initial},
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
}

func (*ParkingAgreementFlow) GetStatus(ctx dex.Context, _ dex.None) (*dex.RPCResult[Status], error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[Status]{Output: p.status(ctx)}, nil
}

func (*ParkingAgreementFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:agreement_progress value-type:json editable:false description:"Agreement progress"
func (*ParkingAgreementFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"agreement_progress": p}}, nil
}

type ActionResult struct {
	ExportNumber int `json:"export_number"`
}

func (*ParkingAgreementFlow) RunNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[ActionResult], error) {
	return overrideNext(ctx, false)
}

func (*ParkingAgreementFlow) SkipNextExport(ctx dex.Context, _ dex.None) (*dex.RPCResult[ActionResult], error) {
	return overrideNext(ctx, true)
}

func overrideNext(ctx dex.Context, skip bool) (*dex.RPCResult[ActionResult], error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if p.Issued == p.Total {
		return nil, fmt.Errorf("the agreement has no remaining scheduled exports")
	}
	p.Issued++
	p.NextDue = time.Now().UTC().Add(exportInterval)

	result := &dex.RPCResult[ActionResult]{Output: ActionResult{ExportNumber: p.Issued}}
	if skip {
		p.Skipped++
	} else {
		result.NextSteps = append(result.NextSteps, dex.MovementOf(ReadTakings{}, export{Number: p.Issued}))
	}
	if p.Issued < p.Total || p.done() == p.Total {
		result.NextSteps = append(result.NextSteps, dex.MovementOf(ScheduleExport{}, nil))
	}
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	return result.CancelSteps(ScheduleExport{}), nil
}

func (*ParkingAgreementFlow) RetryFailedExport(ctx dex.Context, number int) (*dex.RPCResult[ActionResult], error) {
	p, failed, err := takeFailure(ctx, number)
	if err != nil {
		return nil, err
	}
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[ActionResult]{Output: ActionResult{ExportNumber: number}}
	if failed.Export.AmountCents == nil {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(ReadTakings{}, failed.Export)}
	} else {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(BookTakings{}, failed.Export)}
	}
	return result, nil
}

func (*ParkingAgreementFlow) SkipFailedExport(ctx dex.Context, number int) (*dex.RPCResult[ActionResult], error) {
	p, _, err := takeFailure(ctx, number)
	if err != nil {
		return nil, err
	}
	p.Skipped++
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[ActionResult]{Output: ActionResult{ExportNumber: number}}
	if p.done() == p.Total {
		result.NextSteps = []dex.StepMovement{dex.MovementOf(ScheduleExport{}, nil)}
	}
	return result, nil
}

func takeFailure(ctx dex.Context, number int) (agreementProgress, failure, error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return agreementProgress{}, failure{}, err
	}
	failed, ok := p.Failures[number]
	if !ok {
		return agreementProgress{}, failure{}, fmt.Errorf("export %d is not awaiting an operator decision", number)
	}
	delete(p.Failures, number)
	return p, failed, nil
}

func bookingReference(agreementID string, number int) string {
	return fmt.Sprintf("parking:%s:%d", agreementID, number)
}

// dex:group group-id:schedule group-label:"Schedule"
// dex:explanation text:"Wait for the next export deadline and advance the schedule independently of booking."
type ScheduleExport struct {
	dex.StepDefaults
}

func (ScheduleExport) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(progress)},
	}
}

func (ScheduleExport) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if p.Issued == p.Total {
		return dex.SkipWaitImmediately(), nil
	}
	delay := max(0, time.Until(p.nextDue(ctx.FlowStartedAt())))
	return dex.Until(dex.Timer(delay, dex.WithConditionID("export-due"))), nil
}

func (ScheduleExport) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if p.done() == p.Total {
		return dex.GracefulComplete(p.status(ctx)), nil
	}
	if !ctx.HasTimerFired() {
		return dex.DeadEnd(), nil
	}

	p.Issued++
	p.NextDue = p.nextDue(ctx.FlowStartedAt()).Add(exportInterval)
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	item := export{Number: p.Issued}
	if p.Issued == p.Total {
		return dex.GoTo(ReadTakings{}, item), nil
	}
	return dex.GoToMany(
		dex.MovementOf(ReadTakings{}, item),
		dex.MovementOf(ScheduleExport{}, nil),
	), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Read the meter takings for this export number."
type ReadTakings struct {
	dex.StepDefaultsNoWaitFor[export]
	services *Services
}

func (ReadTakings) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 15 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordExportOutcome{}, nil),
	}
}

func (s ReadTakings) Execute(ctx dex.Context, item export) (*dex.StepDecision, error) {
	amount, err := s.services.takings(ctx, ctx.FlowID(), item.Number)
	if err != nil {
		return nil, err
	}
	item.AmountCents = &amount
	return dex.GoTo(BookTakings{}, item), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Book the takings in the treasury ledger with a stable export reference."
type BookTakings struct {
	dex.StepDefaultsNoWaitFor[export]
	services *Services
}

func (BookTakings) GetStepOptions() *dex.StepOptions {
	const attemptTimeout = 2*time.Hour + time.Minute
	return &dex.StepOptions{
		ExecuteMethodTimeout: attemptTimeout,
		HeartbeatTimeout:     attemptTimeout,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, TotalDuration: 3*attemptTimeout + time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordExportOutcome{}, nil),
		ExecuteDurability:    dex.StepDurabilitySync,
	}
}

func (s BookTakings) Execute(ctx dex.Context, item export) (*dex.StepDecision, error) {
	if item.AmountCents == nil {
		return nil, fmt.Errorf("export %d has no recorded takings", item.Number)
	}
	id, err := s.services.book(ctx, bookingRequest{
		Reference:    bookingReference(ctx.FlowID(), item.Number),
		AgreementID:  ctx.FlowID(),
		ExportNumber: item.Number,
		AmountCents:  *item.AmountCents,
	})
	if err != nil {
		return nil, err
	}
	item.BookingID = id
	return dex.GoTo(RecordExportOutcome{}, item), nil
}

// dex:group group-id:export group-label:"Export"
// dex:explanation text:"Record the booking or expose the failure for an operator decision."
type RecordExportOutcome struct {
	dex.StepDefaultsNoWaitFor[export]
}

func (RecordExportOutcome) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(progress)},
	}
}

func (RecordExportOutcome) Execute(ctx dex.Context, item export) (*dex.StepDecision, error) {
	p, err := progress.Get(ctx)
	if err != nil {
		return nil, err
	}
	if failed := ctx.RecoveryError(); failed != nil {
		if p.Failures == nil {
			p.Failures = make(map[int]failure)
		}
		p.Failures[item.Number] = failure{Export: item, Reason: failed.Detail}
	} else {
		p.Booked++
	}
	if err := progress.Set(ctx, p); err != nil {
		return nil, err
	}
	if p.done() == p.Total {
		return dex.GracefulComplete(p.status(ctx)), nil
	}
	return dex.DeadEnd(), nil
}
