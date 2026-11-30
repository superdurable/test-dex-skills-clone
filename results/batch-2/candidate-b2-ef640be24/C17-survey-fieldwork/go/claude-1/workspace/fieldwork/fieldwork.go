// Package fieldwork is the tracked job that runs the fieldwork of one survey
// panel. It is its own top-level Flow: the fieldwork team looks it up, retries
// it, and stops it by its Flow ID (the fieldwork number), and other teams start
// it directly. A study only starts it and listens for its end.
package fieldwork

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// MaxDuration is how long any fieldwork may run. The Flow enforces it itself,
// whoever started it and with whatever start options.
const MaxDuration = 30 * 24 * time.Hour

const (
	StatusCompleted = "completed"
	StatusFailed    = "failed"
)

// PanelService is the external panel service. It runs the survey on a panel
// until it has its responses and returns the response count. It pays
// respondents while it runs, so it must stop as soon as ctx is canceled. The
// key is stable across retries of one fieldwork attempt chain, so a retried
// call must resume instead of starting a second collection.
type PanelService interface {
	CollectResponses(ctx context.Context, panelID, questionnaire, idempotencyKey string) (int, error)
}

// StudyLink says which study a fieldwork belongs to. It is nil for fieldwork
// that another team started directly.
type StudyLink struct {
	StudyNumber string `json:"studyNumber"`
	PanelIndex  int    `json:"panelIndex"`
}

// Request is the start input of a fieldwork.
type Request struct {
	PanelID       string     `json:"panelId"`
	Questionnaire string     `json:"questionnaire"`
	Study         *StudyLink `json:"study,omitempty"`
}

// Outcome is how a fieldwork ended: a response count, or a failure.
type Outcome struct {
	Status        string `json:"status"`
	ResponseCount int    `json:"responseCount"`
	Reason        string `json:"reason,omitempty"`
}

// StudyNotifier tells the owning study that this fieldwork ended. It must be
// safe to repeat.
type StudyNotifier func(ctx context.Context, fieldworkNumber string, link StudyLink, outcome Outcome) error

var (
	RequestAttribute = dex.DefineAttribute[Request]("fieldwork-request")
	OutcomeAttribute = dex.DefineAttribute[Outcome]("fieldwork-outcome")
)

type FieldworkFlow struct {
	dex.FlowDefaults
	panels PanelService
	notify StudyNotifier
}

func NewFieldworkFlow(panels PanelService, notify StudyNotifier) *FieldworkFlow {
	return &FieldworkFlow{panels: panels, notify: notify}
}

func (flow *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(beginFieldwork{}),
		dex.DefineStep(collectResponses{panels: flow.panels, notify: flow.notify}),
		dex.DefineStep(enforceDeadline{notify: flow.notify}),
		dex.DefineStep(failFieldwork{notify: flow.notify}),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{RequestAttribute, OutcomeAttribute}}
}

func (flow *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(flow.GetDexSummary, nil), dex.DefineRPC(flow.GetDexDisplay, nil)}
}

func (*FieldworkFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*FieldworkFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// beginFieldwork records the request and starts the two parallel branches:
// the collection and the 30-day deadline.
//
// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Record the request and start collecting responses together with the 30-day deadline."
type beginFieldwork struct {
	dex.StepDefaultsNoWaitFor[Request]
}

func (beginFieldwork) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	if request.PanelID == "" {
		return dex.ForceFail("fieldwork needs a panel"), nil
	}
	if err := RequestAttribute.Set(ctx, request); err != nil {
		return nil, err
	}
	return dex.GoToMany(
		dex.MovementOf(collectResponses{}, request),
		dex.MovementOf(enforceDeadline{}, request),
	), nil
}

// collectResponses asks the panel service for the response count. The call
// takes days to weeks, so a goroutine heartbeats while it runs.
//
// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service to collect responses and finish with the response count."
type collectResponses struct {
	dex.StepDefaultsNoWaitFor[Request]
	panels PanelService
	notify StudyNotifier
}

func (collectResponses) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: MaxDuration + time.Hour,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    5 * time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    3,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(failFieldwork{}, nil),
	}
}

func (step collectResponses) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	callContext, stopCall := context.WithCancel(ctx)
	heartbeatDone := make(chan struct{})
	go func() {
		defer close(heartbeatDone)
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-callContext.Done():
				return
			case <-ticker.C:
				_ = ctx.RecordHeartbeat("collecting")
			}
		}
	}()
	count, err := step.panels.CollectResponses(callContext, request.PanelID, request.Questionnaire,
		ctx.FlowID()+"/collect")
	stopCall()
	<-heartbeatDone
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, dex.ErrorWithStack(err)
	}
	outcome := Outcome{Status: StatusCompleted, ResponseCount: count}
	if err := recordEnd(ctx, step.notify, request, outcome); err != nil {
		return nil, err
	}
	return dex.ForceComplete(outcome), nil
}

// enforceDeadline ends the fieldwork on its own after 30 days. Ending the Flow
// cancels the collection branch, which stops the panel service.
//
// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"End the fieldwork as failed when 30 days pass without a result."
type enforceDeadline struct {
	dex.StepDefaults
	notify StudyNotifier
}

func (enforceDeadline) WaitFor(_ dex.Context, _ Request) (*dex.Wait, error) {
	return dex.Until(dex.Timer(MaxDuration)), nil
}

func (step enforceDeadline) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	reason := "fieldwork reached its 30-day limit and was ended"
	if err := recordEnd(ctx, step.notify, request, Outcome{Status: StatusFailed, Reason: reason}); err != nil {
		return nil, err
	}
	return dex.ForceFail(reason), nil
}

// failFieldwork is the recovery route of collectResponses.
//
// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"End the fieldwork as failed after the panel service kept failing."
type failFieldwork struct {
	dex.StepDefaultsNoWaitFor[Request]
	notify StudyNotifier
}

func (step failFieldwork) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	reason := "panel service failed"
	if failure := ctx.RecoveryError(); failure != nil {
		reason = fmt.Sprintf("panel service failed: %s", failure.Detail)
	}
	if err := recordEnd(ctx, step.notify, request, Outcome{Status: StatusFailed, Reason: reason}); err != nil {
		return nil, err
	}
	return dex.ForceFail(reason), nil
}

// recordEnd records the outcome and tells the owning study. The caller then
// closes the Flow at once, which cancels the other branch.
func recordEnd(ctx dex.Context, notify StudyNotifier, request Request, outcome Outcome) error {
	if err := OutcomeAttribute.Set(ctx, outcome); err != nil {
		return err
	}
	if request.Study != nil && notify != nil {
		return notify(ctx, ctx.FlowID(), *request.Study, outcome)
	}
	return nil
}

// IsClosedStudyError reports whether err only says that the study is already
// closed, which a notifier ignores.
func IsClosedStudyError(err error) bool {
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	return errors.As(err, &notActive) || errors.As(err, &notFound)
}
