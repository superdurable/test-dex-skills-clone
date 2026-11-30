package survey

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const fieldworkLimit = 30 * 24 * time.Hour

var (
	fieldworkRequest = dex.DefineAttribute[FieldworkRequest]("fieldwork-request")
	fieldworkOutcome = dex.DefineAttribute[Outcome]("fieldwork-outcome")
	stopRequested    = dex.DefineAttribute[bool]("stop-requested")
	deadlineReached  = dex.DefineAttribute[bool]("deadline-reached")
	stopWake         = dex.DefineChannel[bool]("stop-wake")
)

type FieldworkRequest struct {
	Number        string `json:"fieldwork_number"`
	PanelID       string `json:"panel_id"`
	Questionnaire string `json:"questionnaire"`
}

func (r FieldworkRequest) validate() error {
	if blank(r.Number) || blank(r.PanelID) || blank(r.Questionnaire) {
		return errors.New("fieldwork_number, panel_id and questionnaire are required")
	}
	return nil
}

func blank(value string) bool { return strings.TrimSpace(value) == "" }

type FieldworkFlow struct {
	dex.FlowDefaults
	service *PanelService
}

func (flow *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startPanelFieldwork{service: flow.service}),
		dex.DefineStep(checkPanelFieldwork{service: flow.service}),
		dex.DefineStep(stopPanelFieldwork{service: flow.service}),
		dex.DefineStep(resumePanelFieldwork{}),
		dex.DefineStep(resumePanelStop{}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{fieldworkRequest, fieldworkOutcome, stopRequested, deadlineReached},
		Channels:   []dex.ChannelDef{stopWake},
	}
}

func (flow *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.RequestStop, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// dex:field attribute-key:stop-requested value-type:bool editable:false description:"Whether a stop has been requested"
func (*FieldworkFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	requested, err := stopRequested.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"stop-requested": requested}}, nil
}

// dex:field attribute-key:fieldwork-request value-type:json editable:false description:"Fieldwork request"
func (*FieldworkFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	request, err := fieldworkRequest.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"fieldwork-request": request}}, nil
}

func (*FieldworkFlow) RequestStop(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := stopRequested.Set(ctx, true); err != nil {
		return nil, err
	}
	if err := stopWake.Publish(ctx, true); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*FieldworkFlow) HandleTimeout(ctx dex.Context) (*dex.StepDecision, error) {
	// The provider mutations run in one lane, including cleanup. The timeout
	// wakes that lane without overlapping a second stop with it.
	if err := deadlineReached.Set(ctx, true); err != nil {
		return nil, err
	}
	if err := stopWake.Publish(ctx, true); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

func stopReason(ctx dex.Context) (string, error) {
	deadline, err := deadlineReached.Get(ctx)
	if err != nil {
		return "", err
	}
	if deadline || !time.Now().Before(ctx.FlowStartedAt().Add(fieldworkLimit)) {
		return "deadline", nil
	}
	requested, err := stopRequested.Get(ctx)
	if err != nil || !requested {
		return "", err
	}
	return "stop_requested", nil
}

func fieldworkStepOptions(recovery *dex.ExecuteFailure) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 60 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: time.Second,
			MaximumAttempts: 3,
		},
		ExecuteFailure: recovery,
	}
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Start the provider job with a reference unique to this fieldwork run."
type startPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	service *PanelService
}

func (startPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return fieldworkStepOptions(dex.ProceedToOnExecuteFailure(resumePanelFieldwork{}, nil))
}

func (step startPanelFieldwork) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	reason, err := stopReason(ctx)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return dex.GoTo(stopPanelFieldwork{}, stopInput{request, reason, true}), nil
	}
	outcome, err := step.service.start(ctx, request, ctx.RunID())
	if err != nil {
		return nil, err
	}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	if outcome.Status == "running" {
		return dex.GoTo(checkPanelFieldwork{}, request), nil
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Wait for a provider status check or a request to end fieldwork."
type checkPanelFieldwork struct {
	dex.StepDefaults
	service *PanelService
}

func (checkPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return fieldworkStepOptions(dex.ProceedToOnExecuteFailure(resumePanelFieldwork{}, nil))
}

func (checkPanelFieldwork) WaitFor(ctx dex.Context, _ FieldworkRequest) (*dex.Wait, error) {
	remaining := time.Until(ctx.FlowStartedAt().Add(fieldworkLimit))
	delay := min(providerPollInterval(ctx.FlowStartedAt()), max(0, remaining))
	return dex.AnyOf(stopWake.ForOne(), dex.Timer(delay)), nil
}

func providerPollInterval(startedAt time.Time) time.Duration {
	// Observe fast outcomes closely at the start, then reduce polling for
	// fieldwork that normally takes several days.
	switch age := time.Since(startedAt); {
	case age < time.Minute:
		return 2 * time.Second
	case age < 10*time.Minute:
		return 15 * time.Second
	default:
		return time.Minute
	}
}

func (step checkPanelFieldwork) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	reason, err := stopReason(ctx)
	if err != nil {
		return nil, err
	}
	if reason != "" {
		return dex.GoTo(stopPanelFieldwork{}, stopInput{Request: request, Reason: reason}), nil
	}

	outcome, err := step.service.status(ctx, request.Number)
	if err != nil {
		return nil, err
	}
	if outcome.Status == "running" {
		return dex.GoTo(checkPanelFieldwork{}, request), nil
	}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

type stopInput struct {
	Request     FieldworkRequest
	Reason      string
	BeforeStart bool
}

// dex:group group-id:cleanup group-label:"End payments"
// dex:explanation text:"Confirm that the provider stopped paying or that fieldwork already ended."
type stopPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[stopInput]
	service *PanelService
}

func (stopPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return fieldworkStepOptions(dex.ProceedToOnExecuteFailure(resumePanelStop{}, nil))
}

func (step stopPanelFieldwork) Execute(ctx dex.Context, input stopInput) (*dex.StepDecision, error) {
	outcome, err := step.service.stop(ctx, input.Request.Number)
	if err != nil {
		return nil, err
	}
	if input.BeforeStart {
		// The stop also applies to a start that has not reached the service yet.
		// Ensure that this run's reference is used before allowing another run.
		if _, err := step.service.start(ctx, input.Request, ctx.RunID()); err != nil {
			return nil, err
		}
		outcome, err = step.service.stop(ctx, input.Request.Number)
		if err != nil {
			return nil, err
		}
	}
	if outcome.Status == "running" {
		return nil, fmt.Errorf("fieldwork %q is still running after stop", input.Request.Number)
	}
	if outcome.Status == "stopped" {
		outcome.Reason = input.Reason
	}
	if err := fieldworkOutcome.Set(ctx, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// dex:group group-id:fieldwork group-label:"Run fieldwork"
// dex:explanation text:"Resume fieldwork from a fresh state snapshot after a provider error."
type resumePanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
}

func (resumePanelFieldwork) Execute(_ dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	return dex.GoTo(startPanelFieldwork{}, request), nil
}

// dex:group group-id:cleanup group-label:"End payments"
// dex:explanation text:"Retry provider cleanup while keeping the fieldwork number reserved."
type resumePanelStop struct {
	dex.StepDefaultsNoWaitFor[stopInput]
}

func (resumePanelStop) Execute(_ dex.Context, input stopInput) (*dex.StepDecision, error) {
	return dex.GoTo(stopPanelFieldwork{}, input), nil
}

func fieldworkID(number string) string { return businessFlowID("fieldwork", number) }

type Claim struct {
	RunID string `json:"run_id"`
}

var ErrFieldworkConflict = errors.New("fieldwork is already running with different details")

func (app *Application) startFieldwork(ctx context.Context, request FieldworkRequest, requestID string) (Claim, error) {
	if err := request.validate(); err != nil {
		return Claim{}, err
	}
	identity, err := dex.InitialAttribute(fieldworkRequest, request)
	if err != nil {
		return Claim{}, err
	}
	stop, err := dex.InitialAttribute(stopRequested, false)
	if err != nil {
		return Claim{}, err
	}
	deadline, err := dex.InitialAttribute(deadlineReached, false)
	if err != nil {
		return Claim{}, err
	}
	limit := fieldworkLimit
	id := fieldworkID(request.Number)
	runID, err := app.Client.StartFlow(ctx, app.fieldwork, id, request, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		Timeout:        &limit,
		TimeoutPolicy:  dex.TimeoutHandler,
		Attributes:     []dex.InitialAttributeDef{identity, stop, deadline},
	})
	if err == nil {
		return Claim{RunID: runID}, nil
	}
	var conflict *dex.FlowAlreadyStartedError
	if !errors.As(err, &conflict) {
		return Claim{}, err
	}

	// Read the conflicting identity and subsequent outcomes from the same run,
	// even if the number is reused before the caller next reads it.
	info, err := app.Client.DescribeFlow(ctx, id)
	if err != nil {
		return Claim{}, err
	}
	var existing FieldworkRequest
	if _, err := app.Client.GetFlowRunAttributes(ctx, id, info.RunID, dex.ReadAttribute(fieldworkRequest, &existing)); err != nil {
		return Claim{}, err
	}
	if existing != request {
		return Claim{}, ErrFieldworkConflict
	}
	return Claim{RunID: info.RunID}, nil
}

func (app *Application) requestStop(ctx context.Context, number, runID string) error {
	const operation = "end-fieldwork"
	requestID := operation
	id := fieldworkID(number)
	err := app.Client.InvokeRPCWithOptions(ctx, id, app.fieldwork.RequestStop, nil, nil, dex.RPCInvokeOptions{
		RunID:     runID,
		RequestID: &requestID,
	})
	if err == nil {
		return nil
	}
	var inactive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if !errors.As(err, &inactive) && !errors.As(err, &closing) && !flowMissing(err) {
		return err
	}
	info, readErr := app.Client.DescribeFlowRun(ctx, id, runID)
	if readErr != nil {
		return readErr
	}
	if info.Status != dex.FlowRunning {
		return nil
	}
	return err
}

type FieldworkView struct {
	Request       FieldworkRequest `json:"request"`
	RunID         string           `json:"run_id"`
	FlowStatus    string           `json:"flow_status"`
	StopRequested bool             `json:"stop_requested"`
	Outcome       Outcome          `json:"outcome"`
}

func (app *Application) GetFieldwork(ctx context.Context, number, runID string) (FieldworkView, error) {
	id := fieldworkID(number)
	var info dex.FlowInfo
	var err error
	if runID == "" {
		info, err = app.Client.DescribeFlow(ctx, id)
	} else {
		info, err = app.Client.DescribeFlowRun(ctx, id, runID)
	}
	if err != nil {
		return FieldworkView{}, err
	}
	view := FieldworkView{RunID: info.RunID, FlowStatus: info.Status.String()}
	_, err = app.Client.GetFlowRunAttributes(ctx, id, info.RunID,
		dex.ReadAttribute(fieldworkRequest, &view.Request),
		dex.ReadAttribute(stopRequested, &view.StopRequested),
		dex.ReadAttribute(fieldworkOutcome, &view.Outcome),
	)
	if err != nil {
		return FieldworkView{}, err
	}
	if view.Outcome.Status == "" && info.Status == dex.FlowRunning {
		view.Outcome.Status = "starting"
	}
	if info.Status != dex.FlowRunning {
		view.Outcome = terminalOutcome(info, view.Outcome)
	}
	return view, nil
}

func (app *Application) readFieldworkOutcome(ctx context.Context, info dex.FlowInfo) (Outcome, error) {
	var outcome Outcome
	_, err := app.Client.GetFlowRunAttributes(ctx, info.FlowID, info.RunID, dex.ReadAttribute(fieldworkOutcome, &outcome))
	if err != nil {
		return Outcome{}, err
	}
	return terminalOutcome(info, outcome), nil
}

func terminalOutcome(info dex.FlowInfo, outcome Outcome) Outcome {
	if outcome.Status == "" || outcome.Status == "running" {
		return Outcome{Status: "failed", Reason: "fieldwork_run_" + strings.ToLower(info.Status.String()) + "_without_outcome"}
	}
	return outcome
}

func flowMissing(err error) bool {
	var missing *dex.FlowNotFoundError
	return errors.As(err, &missing)
}
