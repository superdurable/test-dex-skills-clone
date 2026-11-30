package studies

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

var (
	// dex:indexed-attribute attribute-key:study-status index-key:keyword2 index-type:keyword value-type:string description:"Study status"
	StudyStatus = dex.DefineAttribute[string]("study-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword2"}))
	// StudyFieldworks holds one record per fieldwork (at most 500), keyed by fieldwork number.
	// Only the steps below write it, one at a time.
	StudyFieldworks = dex.DefineAttribute[map[string]FieldworkRecord]("study-fieldworks")
	// StudyReportAttr is the report researchers read; set once when the study closes.
	StudyReportAttr = dex.DefineAttribute[StudyReport]("study-report")
	// FieldworkReports carries fieldwork outcomes to the study; one Step consumes them.
	FieldworkReports = dex.DefineChannel[FieldworkReport]("fieldwork-reports")
)

// studyReconcileInterval is how often a waiting study re-reads fieldworks that never
// reported (for example one stopped from outside with StopFlow).
const studyReconcileInterval = time.Hour

// StudyFlow runs the fieldwork of all panels of one study and closes it.
type StudyFlow struct {
	dex.FlowDefaults
	client    ClientProvider
	fieldwork *FieldworkFlow
}

// NewFlows builds the study and fieldwork Flows wired to each other.
func NewFlows(panels PanelService, client ClientProvider) (*StudyFlow, *FieldworkFlow) {
	study := &StudyFlow{client: client}
	fieldwork := &FieldworkFlow{panels: panels, client: client, study: study}
	study.fieldwork = fieldwork
	return study, fieldwork
}

func (flow *StudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(startStudyFieldwork{client: flow.client, fieldwork: flow.fieldwork}),
		dex.DefineStep(awaitFieldworkReports{client: flow.client}),
		dex.DefineStep(stopRemainingFieldwork{client: flow.client, fieldwork: flow.fieldwork}),
		dex.DefineStep(compileStudyReport{}),
		dex.DefineStep(failStudy{}),
	}
}

func (*StudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{StudyStatus, StudyFieldworks, StudyReportAttr},
		Channels:   []dex.ChannelDef{FieldworkReports},
	}
}

func (flow *StudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.ReportFieldworkEnded, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// ReportFieldworkEnded queues a fieldwork outcome; one Step records it. Repeats are harmless.
func (*StudyFlow) ReportFieldworkEnded(ctx dex.Context, report FieldworkReport) (*dex.RPCResult[dex.None], error) {
	if err := FieldworkReports.Publish(ctx, report); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*StudyFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:study-status value-type:string editable:false description:"Study status" ui-slot:status
func (*StudyFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	status, err := StudyStatus.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-status": nil}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"study-status": status}}, nil
}

// quorum is the number of ended fieldworks at which the study closes.
func quorum(request StudyRequest) int {
	if request.Kind == KindQuick {
		return (len(request.Panels) + 1) / 2 // half, rounded up
	}
	return len(request.Panels)
}

func loadRecords(ctx dex.Context) (map[string]FieldworkRecord, error) {
	records, err := StudyFieldworks.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return map[string]FieldworkRecord{}, nil
	}
	return records, err
}

func endedCount(records map[string]FieldworkRecord) int {
	count := 0
	for _, record := range records {
		if record.Outcome != nil && record.Outcome.IsEnded() {
			count++
		}
	}
	return count
}

// record stores an outcome unless the fieldwork already has one.
func record(records map[string]FieldworkRecord, number string, outcome FieldworkOutcome) {
	current, known := records[number]
	if !known || current.Outcome != nil {
		return
	}
	current.Outcome = &outcome
	records[number] = current
}

// dex:group group-id:launch group-label:"Launch study"
// dex:explanation text:"Validate the study and start fieldwork on every panel."
type startStudyFieldwork struct {
	dex.StepDefaultsNoWaitFor[StudyRequest]
	client    ClientProvider
	fieldwork *FieldworkFlow
}

func (startStudyFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 8, TotalDuration: time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(failStudy{}, nil),
	}
}

func (step startStudyFieldwork) Execute(ctx dex.Context, request StudyRequest) (*dex.StepDecision, error) {
	if err := ValidateStudyRequest(request); err != nil {
		if err := StudyStatus.Set(ctx, "rejected"); err != nil {
			return nil, err
		}
		return dex.ForceFail("invalid study: " + err.Error()), nil
	}
	records := make(map[string]FieldworkRecord, len(request.Panels))
	for index, panel := range request.Panels {
		number := FieldworkNumberFor(request.StudyNumber, index)
		fieldworkRequest := FieldworkRequest{FieldworkNumber: number, PanelID: panel,
			Questionnaire: request.Questionnaire, StudyNumber: request.StudyNumber}
		requestID := ctx.FlowID() + "/start/" + number
		_, err := step.client().StartFlow(ctx, step.fieldwork, number, fieldworkRequest, dex.StartFlowOptions{
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy:  dex.IDReuseDisallow,
		})
		if err != nil {
			return nil, err
		}
		records[number] = FieldworkRecord{PanelID: panel, FieldworkNumber: number}
	}
	if err := StudyFieldworks.Set(ctx, records); err != nil {
		return nil, err
	}
	if err := StudyStatus.Set(ctx, "fieldwork-running"); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitFieldworkReports{}, request), nil
}

// dex:group group-id:collect group-label:"Collect fieldwork"
// dex:explanation text:"Record fieldwork outcomes as they arrive and close the study when enough have ended."
type awaitFieldworkReports struct {
	dex.StepDefaults
	client ClientProvider
}

func (awaitFieldworkReports) WaitFor(_ dex.Context, _ StudyRequest) (*dex.Wait, error) {
	return dex.AnyOf(
		FieldworkReports.AtLeastAtMost(1, MaxPanels),
		dex.Timer(studyReconcileInterval),
	), nil
}

func (awaitFieldworkReports) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 8, TotalDuration: time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(failStudy{}, nil),
	}
}

func (step awaitFieldworkReports) Execute(ctx dex.Context, request StudyRequest) (*dex.StepDecision, error) {
	records, err := loadRecords(ctx)
	if err != nil {
		return nil, err
	}
	if ctx.HasTimerFired() {
		// Nothing reported in time: read each unfinished fieldwork directly.
		for number, current := range records {
			if current.Outcome != nil {
				continue
			}
			outcome, err := readFieldworkOutcome(ctx, step.client(), number)
			if err != nil {
				return nil, err
			}
			if outcome != nil {
				record(records, number, endedOrFailed(*outcome))
			}
		}
	} else {
		reports, err := FieldworkReports.GetConditionResults(ctx)
		if err != nil {
			return nil, err
		}
		for _, report := range reports {
			record(records, report.FieldworkNumber, endedOrFailed(report.Outcome))
		}
	}
	if err := StudyFieldworks.Set(ctx, records); err != nil {
		return nil, err
	}
	ended := endedCount(records)
	switch {
	case ended == len(request.Panels):
		return dex.GoTo(compileStudyReport{}, request), nil
	case ended >= quorum(request):
		return dex.GoTo(stopRemainingFieldwork{}, request), nil
	}
	return dex.GoTo(awaitFieldworkReports{}, request), nil
}

// endedOrFailed maps a fieldwork that someone else stopped to a failed fieldwork: it
// ended without a response count, and the study did not stop it.
func endedOrFailed(outcome FieldworkOutcome) FieldworkOutcome {
	if outcome.Status == OutcomeStopped {
		return FieldworkOutcome{Status: OutcomeFailed, Reason: "stopped outside the study: " + outcome.Reason}
	}
	return outcome
}

// dex:group group-id:close group-label:"Close study"
// dex:explanation text:"Stop every fieldwork still running so it stops paying respondents."
type stopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[StudyRequest]
	client    ClientProvider
	fieldwork *FieldworkFlow
}

func (stopRemainingFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 10, TotalDuration: 2 * time.Hour},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(failStudy{}, nil),
	}
}

func (step stopRemainingFieldwork) Execute(ctx dex.Context, request StudyRequest) (*dex.StepDecision, error) {
	records, err := loadRecords(ctx)
	if err != nil {
		return nil, err
	}
	for number, current := range records {
		if current.Outcome != nil {
			continue
		}
		outcome, err := step.stop(ctx, number)
		if err != nil {
			return nil, err
		}
		record(records, number, outcome)
	}
	if err := StudyFieldworks.Set(ctx, records); err != nil {
		return nil, err
	}
	return dex.GoTo(compileStudyReport{}, request), nil
}

// stop asks one fieldwork to halt. A fieldwork that ended first keeps its own outcome.
func (step stopRemainingFieldwork) stop(ctx dex.Context, number string) (FieldworkOutcome, error) {
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	requestID := ctx.FlowID() + "/stop/" + number
	var result StopFieldworkResult
	err := step.client().InvokeRPCWithOptions(callCtx, number, step.fieldwork.StopFieldworkForStudy,
		StopFieldworkRequest{Reason: ptr.Any("study closed")}, &result, dex.RPCInvokeOptions{RequestID: &requestID})
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	var closing *dex.FlowClosingError
	switch {
	case err == nil && result.AlreadyEnded:
		return endedOrFailed(result.Outcome), nil
	case err == nil:
		return result.Outcome, nil // stopped
	case errors.As(err, &notActive), errors.As(err, &notFound), errors.As(err, &closing):
		// The fieldwork closed before the stop reached it: use what it recorded.
		outcome, readErr := readFieldworkOutcome(ctx, step.client(), number)
		if readErr != nil {
			return FieldworkOutcome{}, readErr
		}
		if outcome == nil {
			return FieldworkOutcome{}, err // still closing: retry the Step
		}
		return endedOrFailed(*outcome), nil
	}
	return FieldworkOutcome{}, err
}

// dex:group group-id:close group-label:"Close study"
// dex:explanation text:"Build the study report from the fieldwork records and close the study."
type compileStudyReport struct {
	dex.StepDefaultsNoWaitFor[StudyRequest]
}

func (compileStudyReport) Execute(ctx dex.Context, request StudyRequest) (*dex.StepDecision, error) {
	records, err := loadRecords(ctx)
	if err != nil {
		return nil, err
	}
	report := StudyReport{StudyNumber: request.StudyNumber, Kind: request.Kind, Panels: []PanelResult{}}
	for index, panel := range request.Panels {
		number := FieldworkNumberFor(request.StudyNumber, index)
		outcome := records[number].Outcome
		switch {
		case outcome == nil:
			// Not reachable: the report is built only after every fieldwork has an outcome.
		case outcome.Status == OutcomeStopped:
			report.StoppedFieldworks = append(report.StoppedFieldworks, number)
		default:
			report.Panels = append(report.Panels, PanelResult{
				PanelID: panel, FieldworkNumber: number, Failed: outcome.Status == OutcomeFailed,
				Responses: outcome.Responses, FailureReason: outcome.Reason,
			})
		}
	}
	if err := StudyReportAttr.Set(ctx, report); err != nil {
		return nil, err
	}
	if err := StudyStatus.Set(ctx, "closed"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(report), nil
}

// dex:group group-id:close group-label:"Close study"
// dex:explanation text:"Mark the study failed when it cannot start or close its fieldwork."
type failStudy struct {
	dex.StepDefaultsNoWaitFor[StudyRequest]
}

func (failStudy) Execute(ctx dex.Context, _ StudyRequest) (*dex.StepDecision, error) {
	if err := StudyStatus.Set(ctx, "failed"); err != nil {
		return nil, err
	}
	return dex.ForceFail("study could not run its fieldwork"), nil
}
