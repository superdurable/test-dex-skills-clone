package studies

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// FieldworkLimit is how long any fieldwork may run before it is stopped.
const FieldworkLimit = 30 * 24 * time.Hour

// Fieldwork statuses recorded in FieldworkResultAttr. Absent means running.
const (
	StatusCompleted = "completed"
	StatusFailed    = "failed"
	StatusStopped   = "stopped"
)

type FieldworkInput struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
	Polls           int    `json:"polls,omitempty"`
}

type FieldworkResult struct {
	Status        string `json:"status"`
	ResponseCount int    `json:"responseCount,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

type StopRequest struct {
	RequestedBy string `json:"requestedBy"`
}

var (
	FieldworkInfoAttr   = dex.DefineAttribute[FieldworkInput]("fieldwork-info")
	FieldworkResultAttr = dex.DefineAttribute[FieldworkResult]("fieldwork-result")
	StopRequests        = dex.DefineChannel[StopRequest]("stop-requests")
)

// pollInterval backs off from seconds to minutes over a long fieldwork.
func pollInterval(polls int) time.Duration {
	switch {
	case polls < 12:
		return 5 * time.Second
	case polls < 60:
		return 30 * time.Second
	default:
		return 2 * time.Minute
	}
}

// FieldworkFlow is the tracked job for fieldwork on one panel. Its Flow ID is the fieldwork number.
type FieldworkFlow struct {
	dex.FlowDefaults
	panel *PanelClient
}

func NewFieldworkFlow(panel *PanelClient) *FieldworkFlow { return &FieldworkFlow{panel: panel} }

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startFieldwork{panel: f.panel}),
		dex.DefineStep(awaitFieldwork{panel: f.panel}),
		dex.DefineStep(recordFieldworkFailure{panel: f.panel}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{FieldworkInfoAttr, FieldworkResultAttr},
		Channels:   []dex.ChannelDef{StopRequests},
	}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.RequestStop, nil)}
}

// RequestStop queues a stop; the polling step stops the fieldwork at the panel service.
func (*FieldworkFlow) RequestStop(ctx dex.Context, req StopRequest) (*dex.RPCResult[dex.None], error) {
	if err := StopRequests.Publish(ctx, req); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// HandleTimeout ends fieldwork after FieldworkLimit: it stops payments and records the outcome.
func (f *FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	info, err := FieldworkInfoAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	st, err := f.panel.Stop(ctx, info.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	res := resultFromPanel(st)
	if res.Status == StatusStopped {
		res.Reason = "30-day limit reached"
	}
	if err := FieldworkResultAttr.Set(ctx, res); err != nil {
		return nil, err
	}
	return dex.ForceComplete(res), nil
}

func resultFromPanel(st *PanelStatus) FieldworkResult {
	switch st.Status {
	case StatusCompleted:
		return FieldworkResult{Status: StatusCompleted, ResponseCount: st.ResponseCount}
	case StatusFailed:
		return FieldworkResult{Status: StatusFailed}
	default:
		return FieldworkResult{Status: StatusStopped}
	}
}

// FieldworkStartOptions are the start options every starter of fieldwork must use.
func FieldworkStartOptions(requestID string) dex.StartFlowOptions {
	limit := FieldworkLimit
	opts := dex.StartFlowOptions{
		Timeout:       &limit,
		TimeoutPolicy: dex.TimeoutHandler,
		// A retry of fieldwork starts a new run once the previous one has ended.
		IDReusePolicy: dex.IDReuseAllowIfNotRunning,
		TimeoutHandlerOptions: &dex.FlowTimeoutHandlerOptions{
			MethodTimeout: 30 * time.Second,
		},
	}
	if requestID != "" {
		opts.RequestID = &requestID
		opts.AlreadyStarted = &dex.AlreadyStartedOptions{IgnoreError: true}
	}
	return opts
}

// dex:group Fieldwork
// dex:explanation text:"Starts the fieldwork on the panel service with a reference unique to this run."
type startFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelClient
}

func (startFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordFieldworkFailure{}, nil),
	}
}

func (s startFieldwork) Execute(ctx dex.Context, in FieldworkInput) (*dex.StepDecision, error) {
	if err := FieldworkInfoAttr.Set(ctx, in); err != nil {
		return nil, err
	}
	// Stable across retries of this call; new for a later run (a retry of ended fieldwork).
	ref := ctx.FlowID() + "/" + ctx.RunID()
	if _, err := s.panel.Start(ctx, ref, in.FieldworkNumber, in.PanelID, in.Questionnaire); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFieldwork{}, in), nil
}

// dex:group Fieldwork
// dex:explanation text:"Waits for a stop request or the next poll, then records the fieldwork's outcome once it has ended."
type awaitFieldwork struct {
	dex.StepDefaults
	panel *PanelClient
}

func (awaitFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordFieldworkFailure{}, nil),
	}
}

func (awaitFieldwork) WaitFor(_ dex.Context, in FieldworkInput) (*dex.Wait, error) {
	return dex.AnyOf(StopRequests.ForOne(), dex.Timer(pollInterval(in.Polls))), nil
}

func (s awaitFieldwork) Execute(ctx dex.Context, in FieldworkInput) (*dex.StepDecision, error) {
	var st *PanelStatus
	var err error
	stopping := !ctx.HasTimerFired()
	if stopping {
		st, err = s.panel.Stop(ctx, in.FieldworkNumber)
	} else {
		st, err = s.panel.Status(ctx, in.FieldworkNumber)
	}
	if err != nil {
		return nil, err
	}
	if st.Status == "running" {
		// Stop answers with a final status; a still-running answer to a poll loops.
		in.Polls++
		return dex.GoTo(awaitFieldwork{}, in), nil
	}
	res := resultFromPanel(st)
	if stopping && res.Status == StatusStopped {
		res.Reason = "stop requested"
	}
	if err := FieldworkResultAttr.Set(ctx, res); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(res), nil
}

// dex:group Fieldwork
// dex:explanation text:"Stops the fieldwork at the panel service and records that it failed after the Flow ran out of retries."
type recordFieldworkFailure struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelClient
}

func (recordFieldworkFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteMethodTimeout: 30 * time.Second}
}

func (s recordFieldworkFailure) Execute(ctx dex.Context, _ FieldworkInput) (*dex.StepDecision, error) {
	// Best effort: end payments if the panel service answers.
	_, _ = s.panel.Stop(ctx, ctx.FlowID())
	res := FieldworkResult{Status: StatusFailed, Reason: "fieldwork flow could not be tracked to its end"}
	if err := FieldworkResultAttr.Set(ctx, res); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(res), nil
}
