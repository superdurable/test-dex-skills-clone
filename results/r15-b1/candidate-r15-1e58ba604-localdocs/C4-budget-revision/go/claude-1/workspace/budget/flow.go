// Package budget implements the quarterly regional budget revision round as one Dex Flow.
//
// Model: startRound fans out one checkApproval Step per department (parallel, hours long) and
// one awaitNextAdjustment Step. A passed check publishes an event to a Channel. The single
// awaitNextAdjustment loop consumes events one at a time and, for an approved one, runs the
// chain openDraft -> computeFigures -> saveSheet -> finishAdjustment, and only then returns to
// the Channel. Because the loop is one chain, two adjustments are never between "open draft" and
// "save" at once. Failures of any stage route to their own recovery Step and never block the loop.
package budget

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	StatusChecking  = "checking"  // approval check not finished
	StatusApplying  = "applying"  // approved, being applied
	StatusSaved     = "saved"     // adjustment saved
	StatusFailed    = "failed"    // a stage failed after 2 attempts
	StatusWithdrawn = "withdrawn" // spreadsheet reported obsolete; nothing saved
	StatusRejected  = "rejected"  // approval check finished without "passed"; nothing applied
)

type Adjustment struct {
	Department string  `json:"department"`
	AmountUSD  float64 `json:"amountUsd"`
}

type RoundInput struct {
	RoundID     string       `json:"roundId"`
	Adjustments []Adjustment `json:"adjustments"`
}

// DepartmentOutcome is one line of the round report.
type DepartmentOutcome struct {
	Department      string  `json:"department"`
	AmountUSD       float64 `json:"amountUsd"`
	Status          string  `json:"status"`
	Detail          string  `json:"detail,omitempty"`
	DraftNumber     string  `json:"draftNumber,omitempty"`
	SheetVersion    string  `json:"sheetVersion,omitempty"`
	ApplyStartedAt  string  `json:"applyStartedAt,omitempty"`  // RFC 3339 UTC; empty if never applied
	ApplyFinishedAt string  `json:"applyFinishedAt,omitempty"` // RFC 3339 UTC; empty if never applied
}

type Report struct {
	RoundID     string              `json:"roundId"`
	FinishedAt  string              `json:"finishedAt"`
	Departments []DepartmentOutcome `json:"departments"`
}

type DepartmentEvent struct {
	Department string `json:"department"`
	Kind       string `json:"kind"` // approved | rejected | failed
	Detail     string `json:"detail,omitempty"`
}

type applyInput struct {
	Department string  `json:"department"`
	AmountUSD  float64 `json:"amountUsd"`
	StartedAt  string  `json:"startedAt"`
	Draft      string  `json:"draft,omitempty"`
}

type finishInput struct {
	applyInput
	Status       string `json:"status"`
	Detail       string `json:"detail,omitempty"`
	SheetVersion string `json:"sheetVersion,omitempty"`
}

var (
	Outcomes         = dex.DefineAttribute[[]DepartmentOutcome]("department-outcomes")
	RoundReport      = dex.DefineAttribute[Report]("round-report")
	DepartmentEvents = dex.DefineChannel[DepartmentEvent]("department-events")
)

// Per-stage options. Two attempts at most; the retry budget is generous so that the
// 4-hour approval answer of a first attempt never forbids the second attempt.
func options(timeout time.Duration, failure *dex.ExecuteFailure) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: timeout,
		HeartbeatTimeout:     timeout, // one silent HTTP call per attempt
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    2,
			TotalDuration:      24 * time.Hour,
		},
		ExecuteFailure: failure,
	}
}

type BudgetRevisionRoundFlow struct {
	dex.FlowDefaults
	services *Services
}

func NewFlow(services *Services) *BudgetRevisionRoundFlow {
	return &BudgetRevisionRoundFlow{services: services}
}

func (f *BudgetRevisionRoundFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startRound{}),
		dex.DefineStep(checkApproval{services: f.services}),
		dex.DefineStep(checkFailed{}),
		dex.DefineStep(awaitNextAdjustment{}),
		dex.DefineStep(openDraft{services: f.services}),
		dex.DefineStep(computeFigures{services: f.services}),
		dex.DefineStep(saveSheet{services: f.services}),
		dex.DefineStep(finishAdjustment{}),
		dex.DefineStep(adjustmentFailed{}),
	}
}

func (f *BudgetRevisionRoundFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

// The round is read through the Client's Attribute reads; the Dex Web views stay empty.
func (*BudgetRevisionRoundFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*BudgetRevisionRoundFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*BudgetRevisionRoundFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{Outcomes, RoundReport},
		Channels:   []dex.ChannelDef{DepartmentEvents},
	}
}

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func loadOutcomes(ctx dex.Context) ([]DepartmentOutcome, error) {
	list, err := Outcomes.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	return list, err
}

func update(list []DepartmentOutcome, dept string, fn func(*DepartmentOutcome)) {
	for i := range list {
		if list[i].Department == dept {
			fn(&list[i])
		}
	}
}

// ---- start ----

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Records every department as checking and starts all approval checks in parallel plus the one-at-a-time applier."
type startRound struct {
	dex.StepDefaultsNoWaitFor[RoundInput]
}

func (startRound) Execute(ctx dex.Context, in RoundInput) (*dex.StepDecision, error) {
	list := make([]DepartmentOutcome, 0, len(in.Adjustments))
	moves := make([]dex.StepMovement, 0, len(in.Adjustments)+1)
	for _, a := range in.Adjustments {
		list = append(list, DepartmentOutcome{Department: a.Department, AmountUSD: a.AmountUSD, Status: StatusChecking})
		moves = append(moves, dex.MovementOf(checkApproval{}, a))
	}
	if err := Outcomes.Set(ctx, list); err != nil {
		return nil, err
	}
	moves = append(moves, dex.MovementOf(awaitNextAdjustment{}, in.RoundID))
	return dex.GoToMany(moves...), nil
}

// ---- approval ----

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Asks the approval service to check one department's adjustment and reports the result to the applier."
type checkApproval struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
	services *Services
}

func (checkApproval) GetStepOptions() *dex.StepOptions {
	return options(4*time.Hour+30*time.Minute, dex.ProceedToOnExecuteFailure(checkFailed{}, nil))
}

func (s checkApproval) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	result, err := s.services.Check(ctx, a.Department, a.AmountUSD)
	if err != nil {
		return nil, err
	}
	event := DepartmentEvent{Department: a.Department, Kind: "approved"}
	if result != "passed" {
		event = DepartmentEvent{Department: a.Department, Kind: "rejected", Detail: "approval check result: " + result}
	}
	if err := DepartmentEvents.Publish(ctx, event); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Reports that a department's approval check failed after its attempts, so the round does not wait for it."
type checkFailed struct {
	dex.StepDefaultsNoWaitFor[Adjustment]
}

func (checkFailed) Execute(ctx dex.Context, a Adjustment) (*dex.StepDecision, error) {
	detail := "approval check failed"
	if r := ctx.RecoveryError(); r != nil {
		detail += ": " + r.Detail
	}
	if err := DepartmentEvents.Publish(ctx, DepartmentEvent{Department: a.Department, Kind: "failed", Detail: detail}); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

// ---- applier loop ----

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Takes the next approved department, one at a time, and ends the round with the report once every department is settled."
type awaitNextAdjustment struct {
	dex.StepDefaults
}

func allSettled(list []DepartmentOutcome) bool {
	for _, o := range list {
		if o.Status == StatusChecking || o.Status == StatusApplying {
			return false
		}
	}
	return true
}

func (awaitNextAdjustment) WaitFor(ctx dex.Context, _ string) (*dex.Wait, error) {
	list, err := loadOutcomes(ctx)
	if err != nil {
		return nil, err
	}
	if allSettled(list) {
		return dex.SkipWaitImmediately(), nil
	}
	return dex.Until(DepartmentEvents.ForOne()), nil
}

func (awaitNextAdjustment) Execute(ctx dex.Context, roundID string) (*dex.StepDecision, error) {
	list, err := loadOutcomes(ctx)
	if err != nil {
		return nil, err
	}
	if allSettled(list) {
		report := Report{RoundID: roundID, FinishedAt: now(), Departments: list}
		if err := RoundReport.Set(ctx, report); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(report), nil
	}
	events, err := DepartmentEvents.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	ev := events[0]
	if ev.Kind != "approved" {
		status := StatusRejected
		if ev.Kind == "failed" {
			status = StatusFailed
		}
		update(list, ev.Department, func(o *DepartmentOutcome) { o.Status, o.Detail = status, ev.Detail })
		if err := Outcomes.Set(ctx, list); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitNextAdjustment{}, roundID), nil
	}
	in := applyInput{Department: ev.Department, StartedAt: now()}
	update(list, ev.Department, func(o *DepartmentOutcome) {
		o.Status, o.ApplyStartedAt, in.AmountUSD = StatusApplying, in.StartedAt, o.AmountUSD
	})
	if err := Outcomes.Set(ctx, list); err != nil {
		return nil, err
	}
	// The round ID rides along in the Flow attributes via the report; carry it through finish.
	return dex.GoTo(openDraft{}, withRound{applyInput: in, RoundID: roundID}), nil
}

type withRound struct {
	applyInput
	RoundID string `json:"roundId"`
}

type finishWithRound struct {
	finishInput
	RoundID string `json:"roundId"`
}

// ---- apply stages ----

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Opens a revision draft in the spreadsheet service for the approved adjustment."
type openDraft struct {
	dex.StepDefaultsNoWaitFor[withRound]
	services *Services
}

func (openDraft) GetStepOptions() *dex.StepOptions {
	return options(2*time.Minute, dex.ProceedToOnExecuteFailure(adjustmentFailed{}, nil))
}

func (s openDraft) Execute(ctx dex.Context, in withRound) (*dex.StepDecision, error) {
	draft, err := s.services.OpenDraft(ctx, in.Department, in.AmountUSD)
	if err != nil {
		return nil, err
	}
	in.Draft = draft
	return dex.GoTo(computeFigures{}, in), nil
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Computes the revised figures in the open draft; an obsolete adjustment is recorded as withdrawn."
type computeFigures struct {
	dex.StepDefaultsNoWaitFor[withRound]
	services *Services
}

func (computeFigures) GetStepOptions() *dex.StepOptions {
	return options(10*time.Minute, dex.ProceedToOnExecuteFailure(adjustmentFailed{}, nil))
}

func (s computeFigures) Execute(ctx dex.Context, in withRound) (*dex.StepDecision, error) {
	err := s.services.Compute(ctx, in.Department)
	if errors.Is(err, ErrObsolete) {
		return dex.GoTo(finishAdjustment{}, finishWithRound{
			finishInput: finishInput{applyInput: in.applyInput, Status: StatusWithdrawn, Detail: "adjustment is obsolete; nothing saved"},
			RoundID:     in.RoundID}), nil
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(saveSheet{}, in), nil
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Saves the computed draft as the revised budget sheet."
type saveSheet struct {
	dex.StepDefaultsNoWaitFor[withRound]
	services *Services
}

func (saveSheet) GetStepOptions() *dex.StepOptions {
	return options(2*time.Minute, dex.ProceedToOnExecuteFailure(adjustmentFailed{}, nil))
}

func (s saveSheet) Execute(ctx dex.Context, in withRound) (*dex.StepDecision, error) {
	version, err := s.services.Save(ctx, in.Department)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(finishAdjustment{}, finishWithRound{
		finishInput: finishInput{applyInput: in.applyInput, Status: StatusSaved, SheetVersion: version},
		RoundID:     in.RoundID}), nil
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Records a saved or withdrawn adjustment with its finish time and returns to the applier."
type finishAdjustment struct {
	dex.StepDefaultsNoWaitFor[finishWithRound]
}

func (finishAdjustment) Execute(ctx dex.Context, in finishWithRound) (*dex.StepDecision, error) {
	if err := record(ctx, in); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitNextAdjustment{}, in.RoundID), nil
}

// dex:group group-id:apply group-label:"Apply"
// dex:explanation text:"Records an adjustment whose stage failed after its attempts, so the next adjustment can proceed."
type adjustmentFailed struct {
	dex.StepDefaultsNoWaitFor[withRound]
}

func (adjustmentFailed) Execute(ctx dex.Context, in withRound) (*dex.StepDecision, error) {
	detail := "stage failed"
	if r := ctx.RecoveryError(); r != nil {
		detail += ": " + r.Detail
	}
	if err := record(ctx, finishWithRound{
		finishInput: finishInput{applyInput: in.applyInput, Status: StatusFailed, Detail: detail},
		RoundID:     in.RoundID}); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitNextAdjustment{}, in.RoundID), nil
}

func record(ctx dex.Context, in finishWithRound) error {
	list, err := loadOutcomes(ctx)
	if err != nil {
		return err
	}
	finished := now()
	update(list, in.Department, func(o *DepartmentOutcome) {
		o.Status, o.Detail, o.SheetVersion, o.DraftNumber = in.Status, in.Detail, in.SheetVersion, in.Draft
		o.ApplyStartedAt, o.ApplyFinishedAt = in.StartedAt, finished
	})
	if err := Outcomes.Set(ctx, list); err != nil {
		return err
	}
	return nil
}
