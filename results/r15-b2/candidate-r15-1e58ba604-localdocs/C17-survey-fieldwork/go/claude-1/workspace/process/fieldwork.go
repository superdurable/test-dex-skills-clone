package process

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// FieldworkLifetime is the longest a fieldwork may run before it is stopped.
const FieldworkLifetime = 30 * 24 * time.Hour

const (
	StatusRunning   = "running"
	StatusCompleted = "completed"
	StatusFailed    = "failed"
	StatusStopped   = "stopped"
)

// FieldworkInput starts fieldwork on one panel. The Flow ID is the fieldwork number.
type FieldworkInput struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
}

// FieldworkState is the fieldwork's current or final state.
type FieldworkState struct {
	Status        string `json:"status"`
	ResponseCount int    `json:"responseCount,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

type StopFieldworkInput struct {
	Reason string `json:"reason,omitempty"`
}

var (
	FieldworkInputAttr = dex.DefineAttribute[FieldworkInput]("fieldwork-input")
	FieldworkStateAttr = dex.DefineAttribute[FieldworkState]("fieldwork-state")
	// WakeUp interrupts the poll wait so a stop is observed at once.
	WakeUp = dex.DefineChannel[string]("fieldwork-wake-up")
)

// FieldworkFlow is one fieldwork job on one panel.
type FieldworkFlow struct {
	dex.FlowDefaults
	panel *PanelClient
}

func NewFieldworkFlow(panel *PanelClient) *FieldworkFlow { return &FieldworkFlow{panel: panel} }

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startPanelFieldwork{panel: f.panel}),
		dex.DefineStep(awaitFieldworkEnd{panel: f.panel}),
		dex.DefineStep(abandonAfterStartFailure{panel: f.panel}),
		dex.DefineStep(abandonAfterPollFailure{panel: f.panel}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{FieldworkInputAttr, FieldworkStateAttr},
		Channels:   []dex.ChannelDef{WakeUp},
	}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.StopFieldwork, nil)}
}

// StopFieldwork ends the panel's payments at once and wakes the Flow so it
// records the result. Safe to call again. A closed Flow means the fieldwork
// already ended and the caller treats that as nothing to stop.
func (f *FieldworkFlow) StopFieldwork(ctx dex.Context, _ StopFieldworkInput) (*dex.RPCResult[PanelStatus], error) {
	stopped, err := f.panel.Stop(ctx, ctx.FlowID())
	if err != nil {
		return nil, err
	}
	if err := WakeUp.Publish(ctx, "stop"); err != nil {
		return nil, err
	}
	if stopped.Status != StatusStopped {
		// Already ended: report its real outcome.
		if st, err := f.panel.Status(ctx, ctx.FlowID()); err == nil {
			stopped = st
		}
	}
	return &dex.RPCResult[PanelStatus]{Output: stopped}, nil
}

// HandleTimeout ends fieldwork after FieldworkLifetime: stops the panel and closes.
func (f *FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	st, err := f.panel.Stop(ctx, ctx.FlowID())
	if err != nil {
		return nil, err
	}
	state := stateFromPanel(st)
	if state.Status == StatusStopped {
		state.Reason = "stopped after the 30-day limit"
	}
	if err := FieldworkStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.ForceComplete(state), nil
}

func stateFromPanel(st PanelStatus) FieldworkState {
	switch st.Status {
	case StatusCompleted:
		return FieldworkState{Status: StatusCompleted, ResponseCount: st.ResponseCount}
	case StatusFailed:
		return FieldworkState{Status: StatusFailed, Reason: "panel reported failure"}
	case StatusStopped:
		return FieldworkState{Status: StatusStopped}
	}
	return FieldworkState{Status: StatusRunning}
}

func ended(status string) bool { return status != "" && status != StatusRunning }

func pollInterval(n int) time.Duration {
	switch {
	case n < 20:
		return 3 * time.Second
	case n < 80:
		return 10 * time.Second
	}
	return 30 * time.Second
}

type pollInput struct {
	N int `json:"n"`
}

func panelStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: 30 * time.Second,
			TotalDuration: time.Hour,
		},
	}
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Start fieldwork on the panel with a reference derived from this run."
type startPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelClient
}

func (startPanelFieldwork) GetStepOptions() *dex.StepOptions {
	o := panelStepOptions()
	o.ExecuteFailure = dex.ProceedToOnExecuteFailure(abandonAfterStartFailure{}, nil)
	return o
}

func (s startPanelFieldwork) Execute(ctx dex.Context, in FieldworkInput) (*dex.StepDecision, error) {
	// The reference is stable across retries of this run and differs between
	// runs, so a retry of the fieldwork after it ended starts it again.
	reference := ctx.FlowID() + "/" + ctx.RunID()
	st, err := s.panel.Start(ctx, reference, in.FieldworkNumber, in.PanelID, in.Questionnaire)
	if err != nil {
		return nil, err
	}
	state := stateFromPanel(st)
	if err := FieldworkStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	if ended(state.Status) {
		return dex.GracefulComplete(state), nil
	}
	return dex.GoTo(awaitFieldworkEnd{}, pollInput{}), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Wait for a poll interval or a stop, then read the panel status until the fieldwork ends."
type awaitFieldworkEnd struct {
	dex.StepDefaults
	panel *PanelClient
}

func (awaitFieldworkEnd) GetStepOptions() *dex.StepOptions {
	o := panelStepOptions()
	o.ExecuteFailure = dex.ProceedToOnExecuteFailure(abandonAfterPollFailure{}, nil)
	return o
}

func (awaitFieldworkEnd) WaitFor(_ dex.Context, in pollInput) (*dex.Wait, error) {
	return dex.AnyOf(WakeUp.ForOne(), dex.Timer(pollInterval(in.N))), nil
}

func (s awaitFieldworkEnd) Execute(ctx dex.Context, in pollInput) (*dex.StepDecision, error) {
	st, err := s.panel.Status(ctx, ctx.FlowID())
	if err != nil {
		return nil, err
	}
	state := stateFromPanel(st)
	if !ended(state.Status) {
		return dex.GoTo(awaitFieldworkEnd{}, pollInput{N: in.N + 1}), nil
	}
	if err := FieldworkStateAttr.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(state), nil
}

// abandonFieldwork never leaves fieldwork paying respondents when this job gave up.
func abandonFieldwork(ctx dex.Context, panel *PanelClient, why string) (FieldworkState, error) {
	if _, err := panel.Stop(ctx, ctx.FlowID()); err != nil {
		return FieldworkState{}, err
	}
	state := FieldworkState{Status: StatusFailed, Reason: why}
	return state, FieldworkStateAttr.Set(ctx, state)
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Give up after the panel start kept failing and make sure nothing is paying respondents."
type abandonAfterStartFailure struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelClient
}

func (s abandonAfterStartFailure) Execute(ctx dex.Context, _ FieldworkInput) (*dex.StepDecision, error) {
	state, err := abandonFieldwork(ctx, s.panel, "the panel service could not start the fieldwork")
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(state), nil
}

// dex:group group-id:recovery group-label:"Recovery"
// dex:explanation text:"Give up after the panel status kept failing and stop the fieldwork so it stops paying respondents."
type abandonAfterPollFailure struct {
	dex.StepDefaultsNoWaitFor[pollInput]
	panel *PanelClient
}

func (s abandonAfterPollFailure) Execute(ctx dex.Context, _ pollInput) (*dex.StepDecision, error) {
	state, err := abandonFieldwork(ctx, s.panel, "the panel service status could not be read")
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(state), nil
}
