package studies

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	// dex:indexed-attribute attribute-key:fieldwork-status index-key:keyword1 index-type:keyword value-type:string description:"Fieldwork status"
	FieldworkStatus = dex.DefineAttribute[string]("fieldwork-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	// FieldworkOutcomeAttr is set once, when the fieldwork ends, fails or is stopped.
	FieldworkOutcomeAttr = dex.DefineAttribute[FieldworkOutcome]("fieldwork-outcome")
	// FieldworkRequestAttr keeps the start input so an RPC can halt the right panel.
	FieldworkRequestAttr = dex.DefineAttribute[FieldworkRequest]("fieldwork-request")
)

const (
	panelPollInterval = 30 * time.Second
	panelCallTimeout  = 10 * time.Second
)

// StopFieldworkRequest asks a fieldwork to halt.
type StopFieldworkRequest struct {
	Reason *string `json:"reason,omitempty"`
}

// ClientProvider returns the late-bound Client (the Client needs the Registry first).
type ClientProvider func() *dex.Client

// FieldworkFlow is one fieldwork on one panel. Its Flow ID is the fieldwork number.
type FieldworkFlow struct {
	dex.FlowDefaults
	panels PanelService
	client ClientProvider
	study  *StudyFlow
}

func (flow *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startPanelFieldwork{panels: flow.panels}),
		dex.DefineStep(collectResponses{panels: flow.panels}),
		dex.DefineStep(fieldworkDeadline{}),
		dex.DefineStep(haltFieldwork{panels: flow.panels}),
		dex.DefineStep(recordFieldworkBreakdown{}),
		dex.DefineStep(recordHaltFailure{}),
		dex.DefineStep(recordFieldworkOutcome{}),
		dex.DefineStep(reportFieldworkOutcome{client: flow.client, study: flow.study}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{FieldworkStatus, FieldworkOutcomeAttr, FieldworkRequestAttr}}
}

func (flow *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.StopFieldwork, &dex.RPCOptions{
			Action: dex.DefineAction("Stop fieldwork",
				dex.WhenAttributeMatches(FieldworkStatus, dex.AttributeMatchEqual("running")),
				dex.ActionRequiresPermission("fieldwork.stop")),
		}),
		dex.DefineRPC(flow.StopFieldworkForStudy, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// StopFieldwork is the operator action: it halts a running fieldwork through its own
// Steps, so the panel service stops paying respondents.
//
// dex:input field-name:reason value-type:string source:user required:false description:"Why the fieldwork is stopped"
func (flow *FieldworkFlow) StopFieldwork(ctx dex.Context, request StopFieldworkRequest) (*dex.RPCResult[dex.None], error) {
	result, err := flow.StopFieldworkForStudy(ctx, request)
	if err != nil {
		return nil, err
	}
	none := &dex.RPCResult[dex.None]{NextSteps: result.NextSteps}
	if result.Output.AlreadyEnded {
		return none, nil
	}
	return none.CancelSteps(startPanelFieldwork{}, collectResponses{}, fieldworkDeadline{}), nil
}

// StopFieldworkForStudy does the same and also tells the caller whether the fieldwork
// had already ended; a study uses it to keep the outcome that won the race.
func (*FieldworkFlow) StopFieldworkForStudy(ctx dex.Context, request StopFieldworkRequest) (*dex.RPCResult[StopFieldworkResult], error) {
	outcome, err := FieldworkOutcomeAttr.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[StopFieldworkResult]{Output: StopFieldworkResult{AlreadyEnded: true, Outcome: outcome}}, nil
	}
	if !errors.As(err, &notFound) {
		return nil, err
	}
	reason := "stopped on request"
	if request.Reason != nil && *request.Reason != "" {
		reason = *request.Reason
	}
	fieldwork, err := FieldworkRequestAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	end := FieldworkEnd{
		Request: fieldwork,
		Outcome: FieldworkOutcome{Status: OutcomeStopped, Reason: reason},
	}
	result := &dex.RPCResult[StopFieldworkResult]{
		Output:    StopFieldworkResult{Outcome: end.Outcome},
		NextSteps: []dex.StepMovement{dex.MovementOf(haltFieldwork{}, end)},
	}
	return result.CancelSteps(startPanelFieldwork{}, collectResponses{}, fieldworkDeadline{}), nil
}

// The 30-day limit is a durable Timer inside the Flow (fieldworkDeadline), so it holds no
// matter who started the fieldwork or with which start options.

func (*FieldworkFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:fieldwork-status value-type:string editable:false description:"Fieldwork status" ui-slot:status
func (*FieldworkFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := FieldworkStatus.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"fieldwork-status": nil}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"fieldwork-status": status}}, nil
}

// dex:group group-id:run group-label:"Run fieldwork"
// dex:explanation text:"Start fieldwork on the panel service and begin the 30-day limit."
type startPanelFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	panels PanelService
}

func (startPanelFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 5, TotalDuration: 5 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordFieldworkBreakdown{}, nil),
	}
}

func (step startPanelFieldwork) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	// The fieldwork number is the idempotency key: a retry never starts a second fieldwork.
	if err := step.panels.StartFieldwork(ctx, request.PanelID, request.Questionnaire, ctx.FlowID()); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	if err := FieldworkRequestAttr.Set(ctx, request); err != nil {
		return nil, err
	}
	if err := FieldworkStatus.Set(ctx, "running"); err != nil {
		return nil, err
	}
	return dex.GoToMany(
		dex.MovementOf(collectResponses{}, request),
		dex.MovementOf(fieldworkDeadline{}, request),
	), nil
}

// dex:group group-id:run group-label:"Run fieldwork"
// dex:explanation text:"Poll the panel service until the fieldwork has a response count or a failure."
type collectResponses struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	panels PanelService
}

func (collectResponses) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		// The deadline Step ends the fieldwork at 30 days; this bound only caps a stuck attempt.
		ExecuteMethodTimeout: FieldworkMaxDuration + 24*time.Hour,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval: 10 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 5,
			TotalDuration: 2 * (FieldworkMaxDuration + 24*time.Hour),
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordFieldworkBreakdown{}, nil),
	}
}

func (step collectResponses) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		progress, err := step.poll(ctx, request)
		if err != nil {
			return nil, dex.ErrorWithStack(err)
		}
		switch progress.State {
		case "completed":
			return dex.GoTo(recordFieldworkOutcome{}, FieldworkEnd{Request: request,
				Outcome: FieldworkOutcome{Status: OutcomeCompleted, Responses: progress.Responses}}), nil
		case "failed":
			return dex.GoTo(recordFieldworkOutcome{}, FieldworkEnd{Request: request,
				Outcome: FieldworkOutcome{Status: OutcomeFailed, Reason: progress.Reason}}), nil
		}
		if err := ctx.RecordHeartbeat(progress.State); err != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(panelPollInterval):
		}
	}
}

func (step collectResponses) poll(ctx dex.Context, request FieldworkRequest) (FieldworkProgress, error) {
	callCtx, cancel := context.WithTimeout(ctx, panelCallTimeout)
	defer cancel()
	return step.panels.GetFieldworkProgress(callCtx, request.PanelID, ctx.FlowID())
}

// dex:group group-id:run group-label:"Run fieldwork"
// dex:explanation text:"End the fieldwork after 30 days by halting it as failed."
type fieldworkDeadline struct {
	dex.StepDefaults
}

func (fieldworkDeadline) WaitFor(_ dex.Context, _ FieldworkRequest) (*dex.Wait, error) {
	return dex.Until(dex.Timer(FieldworkMaxDuration)), nil
}

func (fieldworkDeadline) Execute(_ dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	end := FieldworkEnd{Request: request,
		Outcome: FieldworkOutcome{Status: OutcomeFailed, Reason: "fieldwork reached its 30-day limit"}}
	return dex.GoTo(haltFieldwork{}, end).CancelSiblingSteps(collectResponses{}), nil
}

// dex:group group-id:finish group-label:"Finish fieldwork"
// dex:explanation text:"Stop the fieldwork on the panel service so it no longer pays respondents."
type haltFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkEnd]
	panels PanelService
}

func (haltFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 5 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 10, TotalDuration: time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordHaltFailure{}, nil),
	}
}

func (step haltFieldwork) Execute(ctx dex.Context, end FieldworkEnd) (*dex.StepDecision, error) {
	if err := step.panels.StopFieldwork(ctx, end.Request.PanelID, ctx.FlowID()); err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	return dex.GoTo(recordFieldworkOutcome{}, end), nil
}

// dex:group group-id:run group-label:"Run fieldwork"
// dex:explanation text:"Turn an exhausted fieldwork Step into a failed outcome and halt the panel."
type recordFieldworkBreakdown struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
}

func (recordFieldworkBreakdown) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	reason := "fieldwork could not be run"
	if failure := ctx.RecoveryError(); failure != nil {
		reason = fmt.Sprintf("fieldwork could not be run: %s", failure.Detail)
	}
	end := FieldworkEnd{Request: request, Outcome: FieldworkOutcome{Status: OutcomeFailed, Reason: reason}}
	return dex.GoTo(haltFieldwork{}, end).CancelSteps(collectResponses{}, fieldworkDeadline{}), nil
}

// dex:group group-id:finish group-label:"Finish fieldwork"
// dex:explanation text:"Record a failed outcome when halting the panel fieldwork itself failed."
type recordHaltFailure struct {
	dex.StepDefaultsNoWaitFor[FieldworkEnd]
}

func (recordHaltFailure) Execute(ctx dex.Context, end FieldworkEnd) (*dex.StepDecision, error) {
	end.Outcome = FieldworkOutcome{Status: OutcomeFailed, Reason: "panel fieldwork could not be halted; check the panel service"}
	return dex.GoTo(recordFieldworkOutcome{}, end), nil
}

// dex:group group-id:finish group-label:"Finish fieldwork"
// dex:explanation text:"Store the fieldwork outcome once; the first outcome wins."
type recordFieldworkOutcome struct {
	dex.StepDefaultsNoWaitFor[FieldworkEnd]
}

func (recordFieldworkOutcome) Execute(ctx dex.Context, end FieldworkEnd) (*dex.StepDecision, error) {
	stored, err := FieldworkOutcomeAttr.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	switch {
	case err == nil:
		end.Outcome = stored
	case errors.As(err, &notFound):
		if err := FieldworkOutcomeAttr.Set(ctx, end.Outcome); err != nil {
			return nil, err
		}
		if err := FieldworkStatus.Set(ctx, end.Outcome.Status); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	return dex.GoTo(reportFieldworkOutcome{}, end).CancelSteps(collectResponses{}, fieldworkDeadline{}), nil
}

// dex:group group-id:finish group-label:"Finish fieldwork"
// dex:explanation text:"Tell the owning study how the fieldwork ended, then complete."
type reportFieldworkOutcome struct {
	dex.StepDefaultsNoWaitFor[FieldworkEnd]
	client ClientProvider
	study  *StudyFlow
}

func (reportFieldworkOutcome) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 5 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 10, TotalDuration: 6 * time.Hour},
	}
}

func (step reportFieldworkOutcome) Execute(ctx dex.Context, end FieldworkEnd) (*dex.StepDecision, error) {
	if studyNumber := end.Request.StudyNumber; studyNumber != "" {
		requestID := "report:" + ctx.FlowID()
		err := step.client().InvokeRPCWithOptions(ctx, StudyFlowID(studyNumber), step.study.ReportFieldworkEnded,
			FieldworkReport{FieldworkNumber: ctx.FlowID(), Outcome: end.Outcome}, nil,
			dex.RPCInvokeOptions{RequestID: &requestID})
		var notActive *dex.FlowNotActiveOrNotFoundError
		var notFound *dex.FlowNotFoundError
		var closing *dex.FlowClosingError
		// A closed study no longer needs the report; it reconciles from this Flow's state.
		if err != nil && !errors.As(err, &notActive) && !errors.As(err, &notFound) && !errors.As(err, &closing) {
			return nil, err
		}
	}
	return dex.GracefulComplete(end.Outcome), nil
}
