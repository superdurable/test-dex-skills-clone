// Package study is the survey study Flow. It starts fieldwork on every panel,
// collects the fieldwork ends, closes by its kind, and keeps the report.
package study

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"researchstudies/fieldwork"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	MinPanels = 2
	MaxPanels = 500

	StatusFieldwork = "fieldwork-running"
	StatusClosed    = "closed"
	StatusRejected  = "rejected"
)

// reconcileAfter is how long the study waits for a fieldwork end signal before
// it checks the fieldwork itself. Every fieldwork ends within MaxDuration, so
// a day more covers a fieldwork that was stopped by someone else and so never
// reported.
const reconcileAfter = fieldwork.MaxDuration + 24*time.Hour

type Request struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

// Validate is the business rule for a study request.
func (request Request) Validate() error {
	if request.StudyNumber == "" || request.Questionnaire == "" {
		return errors.New("a study needs a study number and a questionnaire")
	}
	if request.Kind != KindFull && request.Kind != KindQuick {
		return fmt.Errorf("study kind must be %q or %q", KindFull, KindQuick)
	}
	if len(request.Panels) < MinPanels || len(request.Panels) > MaxPanels {
		return fmt.Errorf("a study needs %d to %d panels", MinPanels, MaxPanels)
	}
	for _, panel := range request.Panels {
		if panel == "" {
			return errors.New("a panel id must not be empty")
		}
	}
	return nil
}

// Needed is how many ended fieldwork close the study.
func (request Request) Needed() int {
	if request.Kind == KindQuick {
		return (len(request.Panels) + 1) / 2
	}
	return len(request.Panels)
}

// FieldworkNumber is the Flow ID of the fieldwork of one panel of a study.
func FieldworkNumber(studyNumber string, panelIndex int) string {
	return fmt.Sprintf("%s-fw-%03d", studyNumber, panelIndex+1)
}

// FieldworkEnd is what a fieldwork reports when it ends.
type FieldworkEnd struct {
	PanelIndex int               `json:"panelIndex"`
	Outcome    fieldwork.Outcome `json:"outcome"`
}

type PanelResult struct {
	PanelIndex      int               `json:"panelIndex"`
	Panel           string            `json:"panel"`
	FieldworkNumber string            `json:"fieldworkNumber"`
	Outcome         fieldwork.Outcome `json:"outcome"`
}

// Report is what researchers read. A full study lists every panel. A quick
// study lists the panels that ended and the fieldwork numbers it stopped.
type Report struct {
	StudyNumber      string        `json:"studyNumber"`
	Kind             string        `json:"kind"`
	Panels           []PanelResult `json:"panels"`
	StoppedFieldwork []string      `json:"stoppedFieldwork,omitempty"`
}

var (
	RequestAttribute  = dex.DefineAttribute[Request]("study-request")
	StatusAttribute   = dex.DefineAttribute[string]("study-status")
	ReportAttribute   = dex.DefineAttribute[Report]("study-report")
	StoppedAttribute  = dex.DefineAttribute[[]string]("stopped-fieldwork")
	PanelResults      = dex.DefineAttributeMap[PanelResult]("panel-results")
	FieldworkEndedBox = dex.DefineChannel[FieldworkEnd]("fieldwork-ended")
)

type ClientProvider func() *dex.Client

type StudyFlow struct {
	dex.FlowDefaults
	clientProvider ClientProvider
	fieldwork      *fieldwork.FieldworkFlow
}

func NewStudyFlow(clientProvider ClientProvider, fieldworkFlow *fieldwork.FieldworkFlow) *StudyFlow {
	return &StudyFlow{clientProvider: clientProvider, fieldwork: fieldworkFlow}
}

func (flow *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startFieldwork{clientProvider: flow.clientProvider, fieldwork: flow.fieldwork}),
		dex.DefineStep(awaitFieldworkEnds{clientProvider: flow.clientProvider}),
		dex.DefineStep(stopRemainingFieldwork{clientProvider: flow.clientProvider}),
		dex.DefineStep(closeStudy{}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RequestAttribute, StatusAttribute, ReportAttribute, StoppedAttribute, PanelResults},
		Channels:   []dex.ChannelDef{FieldworkEndedBox},
	}
}

func (flow *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.ReportFieldworkEnded, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*StudyFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:study-status value-type:string editable:false description:"Study status" ui-slot:status
func (*StudyFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := StatusAttribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return nil, err
	}
	if err != nil {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-status": nil}}, nil
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-status": status}}, nil
}

// ReportFieldworkEnded is called by a fieldwork when it ends. It only
// validates and publishes; the waiting Step records it.
func (*StudyFlow) ReportFieldworkEnded(ctx dex.Context, end FieldworkEnd) (*dex.RPCResult[dex.None], error) {
	request, err := RequestAttribute.Get(ctx)
	if err != nil {
		return nil, err
	}
	if end.PanelIndex < 0 || end.PanelIndex >= len(request.Panels) {
		return nil, fmt.Errorf("study %s has no panel %d", request.StudyNumber, end.PanelIndex)
	}
	if err := FieldworkEndedBox.Publish(ctx, end); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// startFieldwork starts the fieldwork of every panel. Each start has a stable
// request ID, so a retry of this Step repeats the starts safely.
//
// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Validate the study and start fieldwork on every panel."
type startFieldwork struct {
	dex.StepDefaultsNoWaitFor[Request]
	clientProvider ClientProvider
	fieldwork      *fieldwork.FieldworkFlow
}

func (startFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 5 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 5},
	}
}

func (step startFieldwork) Execute(ctx dex.Context, request Request) (*dex.StepDecision, error) {
	if err := request.Validate(); err != nil {
		if err := StatusAttribute.Set(ctx, StatusRejected); err != nil {
			return nil, err
		}
		return dex.ForceFail(err.Error()), nil
	}
	if err := RequestAttribute.Set(ctx, request); err != nil {
		return nil, err
	}
	if err := StatusAttribute.Set(ctx, StatusFieldwork); err != nil {
		return nil, err
	}
	client := step.clientProvider()
	for index, panel := range request.Panels {
		number := FieldworkNumber(request.StudyNumber, index)
		requestID := ctx.FlowID() + "/start/" + number
		_, err := client.StartFlow(ctx, step.fieldwork, number, fieldwork.Request{
			PanelID:       panel,
			Questionnaire: request.Questionnaire,
			Study:         &fieldwork.StudyLink{StudyNumber: request.StudyNumber, PanelIndex: index},
		}, dex.StartFlowOptions{
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy:  dex.IDReuseDisallow,
		})
		var alreadyStarted *dex.FlowAlreadyStartedError
		if err != nil && !errors.As(err, &alreadyStarted) { // someone else's fieldwork under this number is adopted
			return nil, err
		}
		if err := ctx.RecordHeartbeat(index); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(awaitFieldworkEnds{}, nil), nil
}

// awaitFieldworkEnds is the inbound event loop: it consumes the batch of
// fieldwork ends, records them, and loops until enough have ended.
//
// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Record the fieldwork that ended and close the study once enough panels have ended."
type awaitFieldworkEnds struct {
	dex.StepDefaults
	clientProvider ClientProvider
}

func (awaitFieldworkEnds) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.AnyOf(
		FieldworkEndedBox.AtLeastAtMost(1, MaxPanels),
		dex.Timer(reconcileAfter),
	), nil
}

func (awaitFieldworkEnds) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLoadAttributeMaps: []dex.AttributeDef{PanelResults},
		ExecuteMethodTimeout:     10 * time.Minute,
		HeartbeatTimeout:         time.Minute,
	}
}

func (step awaitFieldworkEnds) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	request, err := RequestAttribute.Get(ctx)
	if err != nil {
		return nil, err
	}
	recorded := map[string]bool{}
	for _, key := range PanelResults.AllInstanceKeys(ctx) {
		recorded[key] = true
	}
	ends, err := FieldworkEndedBox.GetConditionResults(ctx)
	if err != nil && !ctx.HasTimerFired() {
		return nil, err
	}
	for _, end := range ends {
		key := strconv.Itoa(end.PanelIndex)
		if recorded[key] { // a repeated report: the first one stands
			continue
		}
		if err := PanelResults.Set(ctx, key, resultOf(request, end.PanelIndex, end.Outcome)); err != nil {
			return nil, err
		}
		recorded[key] = true
	}
	if ctx.HasTimerFired() {
		if err := step.reconcile(ctx, request, recorded); err != nil {
			return nil, err
		}
	}
	if len(recorded) < request.Needed() {
		return dex.GoTo(awaitFieldworkEnds{}, nil), nil
	}
	if request.Kind == KindQuick {
		return dex.GoTo(stopRemainingFieldwork{}, nil), nil
	}
	return dex.GoTo(closeStudy{}, nil), nil
}

// reconcile covers a fieldwork that closed without reporting, for example
// because someone stopped it directly. It runs only after every fieldwork must
// have ended by itself.
func (step awaitFieldworkEnds) reconcile(ctx dex.Context, request Request, recorded map[string]bool) error {
	client := step.clientProvider()
	for index := range request.Panels {
		key := strconv.Itoa(index)
		if recorded[key] {
			continue
		}
		reason := "fieldwork closed without reporting"
		info, err := client.DescribeFlow(ctx, FieldworkNumber(request.StudyNumber, index))
		var notFound *dex.FlowNotFoundError
		switch {
		case errors.As(err, &notFound):
			reason = "fieldwork not found"
		case err != nil:
			return err
		case info.Status == dex.FlowRunning:
			continue
		default:
			reason = fmt.Sprintf("fieldwork closed without reporting (%s)", info.Status)
		}
		outcome := fieldwork.Outcome{Status: fieldwork.StatusFailed, Reason: reason}
		if err := PanelResults.Set(ctx, key, resultOf(request, index, outcome)); err != nil {
			return err
		}
		recorded[key] = true
	}
	return nil
}

func resultOf(request Request, index int, outcome fieldwork.Outcome) PanelResult {
	return PanelResult{
		PanelIndex:      index,
		Panel:           request.Panels[index],
		FieldworkNumber: FieldworkNumber(request.StudyNumber, index),
		Outcome:         outcome,
	}
}

// stopRemainingFieldwork stops every fieldwork still going, so it stops paying
// respondents. A repeat of this Step finds them already stopped.
//
// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Stop the fieldwork of the panels that have not ended."
type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	clientProvider ClientProvider
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLoadAttributeMaps: []dex.AttributeDef{PanelResults},
		ExecuteMethodTimeout:     10 * time.Minute,
		HeartbeatTimeout:         time.Minute,
		ExecuteRetry:             &dex.RetryPolicy{InitialInterval: 5 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 10},
	}
}

func (step stopRemainingFieldwork) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	request, err := RequestAttribute.Get(ctx)
	if err != nil {
		return nil, err
	}
	recorded := map[string]bool{}
	for _, key := range PanelResults.AllInstanceKeys(ctx) {
		recorded[key] = true
	}
	client := step.clientProvider()
	stopped := []string{}
	for index := range request.Panels {
		if recorded[strconv.Itoa(index)] {
			continue
		}
		number := FieldworkNumber(request.StudyNumber, index)
		wasStopped, err := stopOne(ctx, client, number)
		if err != nil {
			return nil, err
		}
		if wasStopped {
			stopped = append(stopped, number)
		}
		if err := ctx.RecordHeartbeat(index); err != nil {
			return nil, err
		}
	}
	if err := StoppedAttribute.Set(ctx, stopped); err != nil {
		return nil, err
	}
	return dex.GoTo(closeStudy{}, nil), nil
}

// stopOne cancels one fieldwork. It returns false when the fieldwork had
// already ended by itself, which is not a stop.
func stopOne(ctx context.Context, client *dex.Client, number string) (bool, error) {
	err := client.StopFlow(ctx, number, dex.StopOptions{})
	if err == nil {
		return true, nil
	}
	var notActive *dex.FlowNotActiveOrNotFoundError
	if !errors.As(err, &notActive) {
		return false, err
	}
	info, err := client.DescribeFlow(ctx, number)
	if err != nil {
		var notFound *dex.FlowNotFoundError
		if errors.As(err, &notFound) {
			return false, nil
		}
		return false, err
	}
	return info.Status == dex.FlowCanceled, nil // stopped by an earlier attempt
}

// closeStudy builds the report and closes the study.
//
// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Write the report and close the study."
type closeStudy struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (closeStudy) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMaps: []dex.AttributeDef{PanelResults}}
}

func (closeStudy) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	request, err := RequestAttribute.Get(ctx)
	if err != nil {
		return nil, err
	}
	report := Report{StudyNumber: request.StudyNumber, Kind: request.Kind, Panels: []PanelResult{}}
	for index := range request.Panels {
		result, err := PanelResults.Get(ctx, strconv.Itoa(index))
		var notFound *dex.AttributeNotFoundError
		if errors.As(err, &notFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		report.Panels = append(report.Panels, result)
	}
	if request.Kind == KindQuick {
		stopped, err := StoppedAttribute.Get(ctx)
		var notFound *dex.AttributeNotFoundError
		if err != nil && !errors.As(err, &notFound) {
			return nil, err
		}
		report.StoppedFieldwork = stopped
	}
	if err := ReportAttribute.Set(ctx, report); err != nil {
		return nil, err
	}
	if err := StatusAttribute.Set(ctx, StatusClosed); err != nil {
		return nil, err
	}
	return dex.ForceComplete(report), nil
}
