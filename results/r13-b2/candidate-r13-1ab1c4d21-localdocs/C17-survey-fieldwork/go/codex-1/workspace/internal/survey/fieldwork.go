package survey

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const fieldworkLimit = 30 * 24 * time.Hour

var (
	fieldworkState   = dex.DefineAttribute[FieldworkState]("fieldwork-state")
	fieldworkHistory = dex.DefineAttribute[map[string]Outcome]("fieldwork-history")
	fieldworkAttempt = dex.DefineAttribute[string]("fieldwork-attempt")
	stopRequests     = dex.DefineChannel[dex.None]("stop-requests")
)

type FieldworkFlow struct {
	dex.FlowDefaults
	panel *PanelService
}

func (f *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(BeginFieldwork{}),
		dex.DefineStep(StartPanel{panel: f.panel}),
		dex.DefineStep(WatchPanel{panel: f.panel}),
		dex.DefineStep(EnforceDeadline{}),
		dex.DefineStep(StopPanel{panel: f.panel}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{fieldworkState, fieldworkHistory, fieldworkAttempt},
		Channels:   []dex.ChannelDef{stopRequests},
	}
}

func (f *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RequestStop, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

func (*FieldworkFlow) RequestStop(ctx dex.Context, runID string) (*dex.RPCResult[bool], error) {
	if ctx.RunID() != runID {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	state, err := fieldworkState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Outcome.Status == Running {
		result := &dex.RPCResult[bool]{
			Output:    true,
			NextSteps: []dex.StepMovement{dex.MovementOf(StopPanel{}, state.Input)},
		}
		return result.CancelSteps(WatchPanel{}), nil
	}
	if !state.Outcome.Terminal() {
		if err := stopRequests.Publish(ctx, nil); err != nil {
			return nil, err
		}
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

func (*FieldworkFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:fieldwork-state value-type:json editable:false description:"Fieldwork run and outcome"
func (*FieldworkFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	state, err := fieldworkState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"fieldwork-state": state}}, nil
}

// dex:group group-id:start group-label:"Start fieldwork"
// dex:explanation text:"Record the run and schedule the panel start and the deadline."
type BeginFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
}

func (BeginFieldwork) Execute(ctx dex.Context, input FieldworkInput) (*dex.StepDecision, error) {
	state := FieldworkState{Input: input, RunID: ctx.RunID(), Outcome: Outcome{Status: Starting}}
	if err := fieldworkState.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoToMany(
		dex.MovementOf(StartPanel{}, input),
		dex.MovementOf(EnforceDeadline{}, input),
	), nil
}

// dex:group group-id:start group-label:"Start fieldwork"
// dex:explanation text:"Start or join the panel job with a stable reference."
type StartPanel struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelService
}

func (StartPanel) GetStepOptions() *dex.StepOptions { return panelStepOptions() }

func (s StartPanel) Execute(ctx dex.Context, input FieldworkInput) (*dex.StepDecision, error) {
	attempt, err := fieldworkAttempt.Get(ctx)
	if err != nil {
		return nil, err
	}
	outcome, err := s.panel.Start(ctx, input, attempt)
	if err != nil {
		return nil, err
	}
	if err := saveOutcome(ctx, input, outcome); err != nil {
		return nil, err
	}
	if outcome.Terminal() {
		return dex.ForceComplete(outcome), nil
	}
	return dex.GoTo(WatchPanel{}, input), nil
}

// dex:group group-id:monitor group-label:"Monitor fieldwork"
// dex:explanation text:"Check the panel result or act on a stop request."
type WatchPanel struct {
	dex.StepDefaults
	panel *PanelService
}

func (WatchPanel) GetStepOptions() *dex.StepOptions { return panelStepOptions() }

func (WatchPanel) WaitFor(_ dex.Context, _ FieldworkInput) (*dex.Wait, error) {
	return dex.AnyOf(stopRequests.ForOne(), dex.Timer(2*time.Second)), nil
}

func (s WatchPanel) Execute(ctx dex.Context, input FieldworkInput) (*dex.StepDecision, error) {
	requests, err := stopRequests.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(requests) != 0 {
		return dex.GoTo(StopPanel{}, input), nil
	}
	outcome, err := s.panel.Status(ctx, input.Number)
	if err != nil {
		return nil, err
	}
	if outcome.Terminal() {
		if err := saveOutcome(ctx, input, outcome); err != nil {
			return nil, err
		}
		return dex.ForceComplete(outcome), nil
	}
	return dex.GoTo(WatchPanel{}, input), nil
}

// dex:group group-id:deadline group-label:"Enforce deadline"
// dex:explanation text:"Stop the panel 30 days after Dex accepted the fieldwork."
type EnforceDeadline struct{ dex.StepDefaults }

func (EnforceDeadline) WaitFor(ctx dex.Context, _ FieldworkInput) (*dex.Wait, error) {
	remaining := max(time.Second, time.Until(ctx.FlowStartedAt().Add(fieldworkLimit)))
	return dex.Until(dex.Timer(remaining, dex.WithConditionID("fieldwork-deadline"))), nil
}

func (EnforceDeadline) Execute(_ dex.Context, input FieldworkInput) (*dex.StepDecision, error) {
	return dex.GoTo(StopPanel{}, input).CancelSteps(StartPanel{}, WatchPanel{}), nil
}

// dex:group group-id:stop group-label:"Stop fieldwork"
// dex:explanation text:"Stop respondent payments and record the provider's terminal outcome."
type StopPanel struct {
	dex.StepDefaultsNoWaitFor[FieldworkInput]
	panel *PanelService
}

func (StopPanel) GetStepOptions() *dex.StepOptions {
	options := panelStepOptions()
	options.ExecuteLockAttributes = []dex.AttributeLock{dex.LockAttribute(fieldworkState)}
	return options
}

func (s StopPanel) Execute(ctx dex.Context, input FieldworkInput) (*dex.StepDecision, error) {
	state, err := fieldworkState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Outcome.Terminal() {
		return dex.ForceComplete(state.Outcome), nil
	}
	outcome, err := s.panel.Stop(ctx, input.Number)
	if err != nil {
		return nil, err
	}
	if !outcome.Terminal() {
		return nil, fmt.Errorf("panel %q is still running after stop", input.Number)
	}
	if err := saveOutcome(ctx, input, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

func saveOutcome(ctx dex.Context, input FieldworkInput, outcome Outcome) error {
	return fieldworkState.Set(ctx, FieldworkState{Input: input, RunID: ctx.RunID(), Outcome: outcome})
}

func panelStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 20 * time.Second,
		HeartbeatTimeout:     20 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{TotalDuration: 365 * 24 * time.Hour, MaximumInterval: 15 * time.Second},
	}
}

type fieldworkSnapshot struct {
	state   FieldworkState
	history map[string]Outcome
	attempt string
}

func readFieldwork(ctx context.Context, client *dex.Client, number string) (fieldworkSnapshot, error) {
	var snapshot fieldworkSnapshot
	_, err := client.GetAttributes(ctx, fieldworkID(number),
		dex.ReadAttribute(fieldworkState, &snapshot.state),
		dex.ReadAttribute(fieldworkHistory, &snapshot.history),
		dex.ReadAttribute(fieldworkAttempt, &snapshot.attempt),
	)
	return snapshot, err
}

func startFieldwork(ctx context.Context, client *dex.Client, flow *FieldworkFlow, input FieldworkInput, retryKey string, history map[string]Outcome) (string, error) {
	key := requestKey("fieldwork", input)
	policy := dex.IDReuseDisallow
	if retryKey != "" {
		key = requestKey("fieldwork-retry", []string{input.Number, retryKey})
		policy = dex.IDReuseAllowIfNotRunning
	}
	state, err := dex.InitialAttribute(fieldworkState, FieldworkState{Input: input, Outcome: Outcome{Status: Starting}})
	if err != nil {
		return "", err
	}
	attempt, err := dex.InitialAttribute(fieldworkAttempt, key)
	if err != nil {
		return "", err
	}
	attributes := []dex.InitialAttributeDef{state, attempt}
	if len(history) > 0 {
		previous, err := dex.InitialAttribute(fieldworkHistory, history)
		if err != nil {
			return "", err
		}
		attributes = append(attributes, previous)
	}
	return client.StartFlow(ctx, flow, fieldworkID(input.Number), input, dex.StartFlowOptions{
		Attributes:     attributes,
		RequestID:      &key,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  policy,
	})
}

// stopFieldwork targets the claimed Dex run even if the number has been reused.
func stopFieldwork(ctx context.Context, client *dex.Client, flow *FieldworkFlow, number, runID string) error {
	key := requestKey("stop-fieldwork", runID)
	var accepted bool
	err := client.InvokeRPCWithOptions(ctx, fieldworkID(number), flow.RequestStop, runID, &accepted,
		dex.RPCInvokeOptions{RequestID: &key})
	var inactive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &inactive) || errors.As(err, &closing) {
		return nil // The caller reconciles the terminal outcome from stored state.
	}
	return err
}
