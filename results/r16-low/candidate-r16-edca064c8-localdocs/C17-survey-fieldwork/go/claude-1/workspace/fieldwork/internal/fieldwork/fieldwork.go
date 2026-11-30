// Package fieldwork defines the FieldworkFlow: one fieldwork on one panel, tracked by its
// fieldwork number (the Flow ID).
package fieldwork

import (
	"errors"
	"time"

	"fieldwork/internal/panel"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// MaxDuration is how long any fieldwork may run before it is ended on its own.
	MaxDuration = 30 * 24 * time.Hour

	StatusCompleted = "completed"
	StatusFailed    = "failed"
	StatusStopped   = "stopped"
	StatusTimedOut  = "timed_out"
)

// Request is the business identity of one fieldwork.
type Request struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
}

// Outcome is how a run of fieldwork ended. RunID ties it to one run of the fieldwork number.
type Outcome struct {
	RunID         string `json:"runId"`
	Status        string `json:"status"`
	ResponseCount int    `json:"responseCount"`
	Detail        string `json:"detail,omitempty"`
}

var (
	RequestAttr = dex.DefineAttribute[Request]("fieldwork-request")
	OutcomeAttr = dex.DefineAttribute[Outcome]("fieldwork-outcome")
)

// Snapshot is what GetFieldwork returns; Status is "running" until an outcome exists.
type Snapshot struct {
	Request Request  `json:"request"`
	Status  string   `json:"status"`
	Outcome *Outcome `json:"outcome,omitempty"`
}

type StopInput struct {
	Reason string `json:"reason"`
}

type StopResult struct {
	// AlreadyEnded is true when the fieldwork had already ended and nothing changed.
	AlreadyEnded bool `json:"alreadyEnded"`
}

type awaitInput struct {
	Request Request `json:"request"`
	Polls   int     `json:"polls"`
}

type stopPanelInput struct {
	Request Request `json:"request"`
	Reason  string  `json:"reason"`
}

// StartOptions are the Flow start options every starter of fieldwork must use.
func StartOptions(requestID string, request Request) (dex.StartFlowOptions, error) {
	attr, err := dex.InitialAttribute(RequestAttr, request)
	if err != nil {
		return dex.StartFlowOptions{}, err
	}
	timeout := MaxDuration
	return dex.StartFlowOptions{
		Timeout:       &timeout,
		TimeoutPolicy: dex.TimeoutHandler,
		TimeoutHandlerOptions: &dex.FlowTimeoutHandlerOptions{
			MethodTimeout: time.Minute,
			Retry:         &dex.RetryPolicy{InitialInterval: 5 * time.Second, MaximumInterval: time.Minute},
		},
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		RequestID:      &requestID,
		Attributes:     []dex.InitialAttributeDef{attr},
	}, nil
}

// FieldworkFlow is the fieldwork job.
type FieldworkFlow struct {
	dex.FlowDefaults
	panels       *panel.Client
	pollInterval time.Duration
}

func NewFlow(panels *panel.Client, pollInterval time.Duration) *FieldworkFlow {
	if pollInterval < time.Second {
		pollInterval = time.Second
	}
	return &FieldworkFlow{panels: panels, pollInterval: pollInterval}
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startPanelFieldwork{panels: f.panels}),
		dex.DefineStep(awaitPanelFieldwork{panels: f.panels, interval: f.pollInterval}),
		dex.DefineStep(stopPanelFieldwork{panels: f.panels}),
		dex.DefineStep(abandonFieldwork{panels: f.panels}),
		dex.DefineStep(abandonFromAwait{panels: f.panels}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{RequestAttr, OutcomeAttr}}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.StopFieldwork, nil),
		dex.DefineRPC(f.GetFieldwork, nil),
	}
}

func isNotFound(err error) bool {
	var notFound *dex.AttributeNotFoundError
	return errors.As(err, &notFound)
}

func readOutcome(ctx dex.Context) (*Outcome, error) {
	outcome, err := OutcomeAttr.Get(ctx)
	if isNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &outcome, nil
}

// GetFieldwork is a read-only lookup of the fieldwork's state.
func (*FieldworkFlow) GetFieldwork(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	request, err := RequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	outcome, err := readOutcome(ctx)
	if err != nil {
		return nil, err
	}
	snapshot := Snapshot{Request: request, Status: "running", Outcome: outcome}
	if outcome != nil {
		snapshot.Status = outcome.Status
	}
	return &dex.RPCResult[Snapshot]{Output: snapshot}, nil
}

// StopFieldwork stops running fieldwork: it cancels the tracking Steps and starts a Step
// that stops the fieldwork at the panel service and records the outcome. Fieldwork that has
// already ended is left as it is.
func (*FieldworkFlow) StopFieldwork(ctx dex.Context, input StopInput) (*dex.RPCResult[StopResult], error) {
	outcome, err := readOutcome(ctx)
	if err != nil {
		return nil, err
	}
	if outcome != nil {
		return &dex.RPCResult[StopResult]{Output: StopResult{AlreadyEnded: true}}, nil
	}
	request, err := RequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	result := &dex.RPCResult[StopResult]{
		Output: StopResult{},
		NextSteps: []dex.StepMovement{
			dex.MovementOf(stopPanelFieldwork{}, stopPanelInput{Request: request, Reason: input.Reason}),
		},
	}
	return result.CancelSteps(startPanelFieldwork{}, awaitPanelFieldwork{}, stopPanelFieldwork{}, abandonFieldwork{}, abandonFromAwait{}), nil
}

// HandleTimeout ends fieldwork on its own after MaxDuration: payments are stopped at the
// panel service, then the outcome is recorded.
func (f *FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	if existing, err := readOutcome(ctx); err != nil {
		return nil, err
	} else if existing != nil {
		return dex.ForceComplete(*existing), nil
	}
	request, err := RequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	outcome, err := endAtPanel(ctx, f.panels, request, StatusTimedOut, "fieldwork reached the 30 day limit")
	if err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// endAtPanel stops the fieldwork at the panel (idempotent), maps the status the panel answers
// to an outcome, and records it. A fieldwork that had already ended keeps its own status.
func endAtPanel(ctx dex.Context, panels *panel.Client, request Request, wanted, detail string) (Outcome, error) {
	status, err := panels.Stop(ctx, request.FieldworkNumber)
	if err != nil {
		return Outcome{}, err
	}
	outcome := Outcome{RunID: ctx.RunID()}
	switch status.Status {
	case "completed":
		outcome.Status, outcome.ResponseCount = StatusCompleted, status.ResponseCount
	case "failed":
		outcome.Status = StatusFailed
	default: // stopped
		outcome.Status, outcome.Detail = wanted, detail
	}
	if err := OutcomeAttr.Set(ctx, outcome); err != nil {
		return Outcome{}, err
	}
	return outcome, nil
}

// --- Steps ---

// dex:group group-id:"fieldwork" group-label:"Fieldwork"
// dex:explanation text:"Starts the fieldwork on the panel service with a reference unique to this run."
type startPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[Request]
	panels *panel.Client
}

func (startPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, MaximumInterval: time.Minute, TotalDuration: 30 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(abandonFieldwork{}, nil),
	}
}

func (s startPanelFieldwork) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	// The reference is stable across retries of this run and new for a later run.
	reference := ctx.FlowID() + "/" + ctx.RunID()
	if _, err := s.panels.Start(ctx, reference, request.FieldworkNumber, request.PanelID, request.Questionnaire); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitPanelFieldwork{}, awaitInput{Request: request}), nil
}

// dex:group group-id:"fieldwork" group-label:"Fieldwork"
// dex:explanation text:"Polls the panel service until the fieldwork has ended, then records the outcome."
type awaitPanelFieldwork struct {
	dex.StepDefaults
	panels   *panel.Client
	interval time.Duration
}

func (awaitPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 5 * time.Second, MaximumInterval: 5 * time.Minute, TotalDuration: 6 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(abandonFromAwait{}, nil),
	}
}

func (s awaitPanelFieldwork) WaitFor(_ dex.Context, in awaitInput) (*dex.Wait, error) {
	// Fieldwork runs for days: poll more slowly as it gets older, at most every 10 minutes.
	interval := s.interval * time.Duration(1+in.Polls/30)
	if interval > 10*time.Minute {
		interval = 10 * time.Minute
	}
	return dex.Until(dex.Timer(interval)), nil
}

func (s awaitPanelFieldwork) Execute(ctx dex.Context, in awaitInput) (*dex.StepDecision, error) {
	status, err := s.panels.Get(ctx, in.Request.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	outcome := Outcome{RunID: ctx.RunID()}
	switch status.Status {
	case "running":
		return dex.GoTo(awaitPanelFieldwork{}, awaitInput{Request: in.Request, Polls: in.Polls + 1}), nil
	case "completed":
		outcome.Status, outcome.ResponseCount = StatusCompleted, status.ResponseCount
	case "stopped":
		outcome.Status, outcome.Detail = StatusStopped, "stopped at the panel service"
	default:
		outcome.Status = StatusFailed
	}
	if err := OutcomeAttr.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(outcome), nil
}

// abandonFromAwait adapts the polling input to abandonFieldwork's.
//
// dex:group group-id:"recovery" group-label:"Recovery"
// dex:explanation text:"Gives up tracking after polling kept failing: stops the fieldwork and records it as failed."
type abandonFromAwait struct {
	dex.StepDefaultsNoWaitFor[awaitInput]
	panels *panel.Client
}

func (s abandonFromAwait) Execute(ctx dex.Context, in awaitInput) (*dex.StepDecision, error) {
	outcome, err := endAtPanel(ctx, s.panels, in.Request, StatusFailed, "fieldwork could not be tracked")
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(outcome), nil
}

// dex:group group-id:"recovery" group-label:"Recovery"
// dex:explanation text:"Gives up on fieldwork that could not be started: stops it at the panel service and records it as failed."
type abandonFieldwork struct {
	dex.StepDefaultsNoWaitFor[Request]
	panels *panel.Client
}

func (abandonFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: time.Minute}
}

func (s abandonFieldwork) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	outcome, err := endAtPanel(ctx, s.panels, request, StatusFailed, "fieldwork could not be started")
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(outcome), nil
}

// dex:group group-id:"fieldwork" group-label:"Fieldwork"
// dex:explanation text:"Stops the fieldwork at the panel service so it no longer pays respondents, and records the outcome."
type stopPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[stopPanelInput]
	panels *panel.Client
}

func (stopPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: time.Minute}
}

func (s stopPanelFieldwork) Execute(ctx dex.Context, in stopPanelInput) (*dex.StepDecision, error) {
	if existing, err := readOutcome(ctx); err != nil {
		return nil, err
	} else if existing != nil {
		return dex.GracefulComplete(*existing), nil
	}
	reason := in.Reason
	if reason == "" {
		reason = "stopped on request"
	}
	outcome, err := endAtPanel(ctx, s.panels, in.Request, StatusStopped, reason)
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(outcome), nil
}

// IsGone reports whether an error from invoking an RPC on a fieldwork means it is not
// running (no run, or already closing).
func IsGone(err error) bool {
	var a *dex.FlowNotActiveOrNotFoundError
	var b *dex.FlowNotFoundError
	var c *dex.FlowClosingError
	return errors.As(err, &a) || errors.As(err, &b) || errors.As(err, &c)
}
