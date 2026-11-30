// Package surveyfieldwork starts fieldwork on every panel of a study as a top-level Flow named by
// its fieldwork number. A full study waits for all of them; a quick study closes at half
// (rounded up) and stops the rest.
package surveyfieldwork

import (
	"errors"
	"fmt"
	"sort"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	StudyReportAttribute = dex.DefineAttribute[StudyReport]("studyReport")
	// FieldworkRecords holds one record per fieldwork, keyed by fieldwork number.
	FieldworkRecords = dex.DefineAttributeMap[FieldworkRecord]("fieldworkRecords")
	// FieldworkRecordsLock serializes every write to FieldworkRecords; it stores no value.
	FieldworkRecordsLock = dex.DefineAttribute[bool]("fieldworkRecordsLock")
	// FieldworkAdmitted gets one message per start decision: true when a run was claimed.
	FieldworkAdmitted = dex.DefineChannel[bool]("fieldworkAdmitted")
	// FieldworkEnded gets one message, the fieldwork number, when a claimed run is confirmed ended.
	FieldworkEnded = dex.DefineChannel[string]("fieldworkEnded")
	// FieldworkReported wakes the Step that tracks a fieldwork when its report arrives.
	FieldworkReported = dex.DefineChannelMap[bool]("fieldworkReported")
)

// SurveyStudyFlow runs one study.
type SurveyStudyFlow struct {
	dex.FlowDefaults
	fieldwork dex.Flow
	getClient func() *dex.Client
	intervals TrackingIntervals
}

// NewSurveyStudyFlow returns the study Flow over the fieldwork Flow it starts.
// getClient may return nil until bootstrap completes.
func NewSurveyStudyFlow(fieldwork dex.Flow, getClient func() *dex.Client, intervals TrackingIntervals) *SurveyStudyFlow {
	return &SurveyStudyFlow{fieldwork: fieldwork, getClient: getClient, intervals: intervals}
}

func (flow *SurveyStudyFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartSurveyStudy{}),
		dex.DefineStep(StartFieldwork{fieldwork: flow.fieldwork, getClient: flow.getClient}),
		dex.DefineStep(ClaimFieldwork{}),
		dex.DefineStep(AwaitFieldworkAdmissions{}),
		dex.DefineStep(AwaitFieldwork{getClient: flow.getClient, intervals: flow.intervals}),
		dex.DefineStep(RecordFieldworkEnd{}),
		dex.DefineStep(CloseSurveyStudy{}),
		dex.DefineStep(StopRemainingFieldwork{getClient: flow.getClient}),
		dex.DefineStep(FinishSurveyStudy{}),
	}
}

func (flow *SurveyStudyFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.RecordFieldworkResult, &dex.RPCOptions{
			LockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
			LoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*SurveyStudyFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{StudyReportAttribute, FieldworkRecords, FieldworkRecordsLock},
		Channels:   []dex.ChannelDef{FieldworkAdmitted, FieldworkEnded, FieldworkReported},
	}
}

// GetDexSummary shows no fields; researchers read the studyReport Attribute.
func (*SurveyStudyFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows no fields; researchers read the studyReport Attribute.
func (*SurveyStudyFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// RecordFieldworkResult caches the count a claimed run reports and wakes its tracking Step.
// The run has not completed when it reports, so the report never ends the record. A report
// from another run, a repeated report, or one for a number this study does not track changes nothing.
func (*SurveyStudyFlow) RecordFieldworkResult(ctx dex.Context, report FieldworkReport) (*dex.RPCResult[dex.None], error) {
	record, found, err := loadFieldworkRecord(ctx, report.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	if !found || record.Status != FieldworkStarted || record.RunID != report.RunID || record.ResponseCount != nil {
		return &dex.RPCResult[dex.None]{}, nil
	}
	count := report.ResponseCount
	record.ResponseCount = &count
	if err := FieldworkRecords.Set(ctx, report.FieldworkNumber, record); err != nil {
		return nil, err
	}
	if err := FieldworkReported.Publish(ctx, report.FieldworkNumber, true); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// loadFieldworkRecord returns the loaded record of a fieldwork and whether it exists.
func loadFieldworkRecord(ctx dex.Context, fieldworkNumber string) (FieldworkRecord, bool, error) {
	record, err := FieldworkRecords.Get(ctx, fieldworkNumber)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return FieldworkRecord{}, false, nil
	}
	return record, err == nil, err
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Open the report, register every fieldwork number as pending, and start fieldwork on every panel."
type StartSurveyStudy struct {
	dex.StepDefaultsNoWaitFor[SurveyStudy]
}

// GetStepOptions takes the records lock, so registration never races a start or a report.
func (StartSurveyStudy) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
	}
}

func (StartSurveyStudy) Execute(ctx dex.Context, study SurveyStudy) (*dex.StepDecision, error) {
	if len(study.PanelIDs) < MinPanels || len(study.PanelIDs) > MaxPanels {
		return dex.ForceFail(fmt.Sprintf("a study needs %d to %d panels", MinPanels, MaxPanels)), nil
	}
	seen := make(map[string]bool, len(study.PanelIDs))
	for _, panelID := range study.PanelIDs {
		if seen[panelID] {
			return dex.ForceFail("duplicate panel: " + panelID), nil
		}
		seen[panelID] = true
	}
	report := StudyReport{
		StudyNumber: study.StudyNumber, Kind: study.Kind, EndedPanels: []EndedPanel{},
		StoppedFieldworkNumbers: []string{}, RejectedFieldworkNumbers: []string{},
	}
	if err := StudyReportAttribute.Set(ctx, report); err != nil {
		return nil, err
	}
	movements := make([]dex.StepMovement, 0, len(study.PanelIDs)+1)
	movements = append(movements, dex.MovementOf(AwaitFieldworkAdmissions{},
		AdmissionWait{Kind: study.Kind, PanelCount: len(study.PanelIDs)}))
	for _, request := range fieldworkRequests(ctx.FlowID(), study) {
		record := FieldworkRecord{PanelID: request.PanelID, Status: FieldworkPending}
		if err := FieldworkRecords.Set(ctx, request.FieldworkNumber, record); err != nil {
			return nil, err
		}
		movements = append(movements, dex.MovementOf(StartFieldwork{}, request))
	}
	return dex.GoToMany(movements...), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Start the panel's fieldwork as a top-level Flow named by its fieldwork number, holding no lock."
type StartFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	fieldwork dex.Flow
	getClient func() *dex.Client
}

// Execute takes no lock: the report RPC takes the records lock, so Client calls run outside it.
func (step StartFieldwork) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	client := step.getClient()
	if client == nil {
		return nil, errClientUnavailable
	}
	requestID, err := fieldworkStartRequestID(request)
	if err != nil {
		return nil, err
	}
	// A retried Execute sends the same Request ID, so Dex returns the run it already started.
	runID, err := startFieldworkRun(ctx, client, step.fieldwork, request, requestID, dex.IDReuseDisallow)
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		// Another start created this number; track it only when its business identity matches.
		runID, err = claimExistingRun(ctx, client, request)
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(ClaimFieldwork{}, FieldworkStartResult{Request: request, RunID: runID}), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Under the records lock, record the claimed run or the rejected admission once."
type ClaimFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkStartResult]
}

// GetStepOptions takes the records lock, so the claim never races a report or the close.
func (ClaimFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (ClaimFieldwork) Execute(ctx dex.Context, result FieldworkStartResult) (*dex.StepDecision, error) {
	request, runID := result.Request, result.RunID
	record, found, err := loadFieldworkRecord(ctx, request.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	// Recheck the record: only a pending start is decided, so each start counts once.
	if !found || record.Status != FieldworkPending {
		return dex.GracefulComplete(nil), nil
	}
	if runID == "" {
		record.Status = FieldworkRejected
		if err := FieldworkRecords.Set(ctx, request.FieldworkNumber, record); err != nil {
			return nil, err
		}
		if err := FieldworkAdmitted.Publish(ctx, false); err != nil {
			return nil, err
		}
		return dex.GracefulComplete(nil), nil
	}
	record.Status = FieldworkStarted
	record.RunID = runID
	if err := FieldworkRecords.Set(ctx, request.FieldworkNumber, record); err != nil {
		return nil, err
	}
	if err := FieldworkAdmitted.Publish(ctx, true); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitFieldwork{}, TrackedFieldwork{FieldworkNumber: request.FieldworkNumber, RunID: runID}), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Wait until every panel's start is decided, then set how many ended fieldwork close the study."
type AwaitFieldworkAdmissions struct{ dex.StepDefaults }

// GetStepOptions takes the records lock and loads the records to count the claimed runs.
func (AwaitFieldworkAdmissions) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (AwaitFieldworkAdmissions) WaitFor(_ dex.Context, wait AdmissionWait) (*dex.Wait, error) {
	return dex.Until(FieldworkAdmitted.ForN(wait.PanelCount)), nil
}

func (AwaitFieldworkAdmissions) Execute(ctx dex.Context, wait AdmissionWait) (*dex.StepDecision, error) {
	admitted := 0
	for _, number := range FieldworkRecords.AllInstanceKeys(ctx) {
		record, err := FieldworkRecords.Get(ctx, number)
		if err != nil {
			return nil, err
		}
		if record.Status != FieldworkRejected {
			admitted++
		}
	}
	// Rejected admissions never count toward the quorum.
	needed := admitted
	if wait.Kind == StudyKindQuick {
		needed = min(quorumOf(wait.PanelCount), admitted)
	}
	if needed == 0 {
		report, err := buildClosedReport(ctx)
		if err != nil {
			return nil, err
		}
		return dex.ForceComplete(report), nil
	}
	return dex.GoTo(CloseSurveyStudy{}, QuorumWait{EndedNeeded: needed}), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Read the claimed fieldwork run on a report or at each interval, holding no lock, until it has ended."
type AwaitFieldwork struct {
	dex.StepDefaults
	getClient func() *dex.Client
	intervals TrackingIntervals
}

// GetStepOptions loads the records without the lock; RecordFieldworkEnd rechecks them under it.
func (AwaitFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (step AwaitFieldwork) WaitFor(_ dex.Context, tracked TrackedFieldwork) (*dex.Wait, error) {
	interval := step.intervals.Reconcile
	if tracked.ConfirmSoon {
		interval = step.intervals.Confirm
	}
	return dex.AnyOf(FieldworkReported.ForOne(tracked.FieldworkNumber), dex.Timer(interval)), nil
}

func (step AwaitFieldwork) Execute(ctx dex.Context, tracked TrackedFieldwork) (*dex.StepDecision, error) {
	record, found, err := loadFieldworkRecord(ctx, tracked.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	if !found || record.Status != FieldworkStarted || record.RunID != tracked.RunID {
		return dex.GracefulComplete(nil), nil
	}
	client := step.getClient()
	if client == nil {
		return nil, errClientUnavailable
	}
	// Only the claimed run's terminal state ends the record; a report alone never does.
	ended, err := reconcileFieldwork(ctx, client, tracked.FieldworkNumber, record)
	if err != nil {
		return nil, err
	}
	if ended.Status == FieldworkStarted {
		tracked.ConfirmSoon = record.ResponseCount != nil
		return dex.GoTo(AwaitFieldwork{}, tracked), nil
	}
	return dex.GoTo(RecordFieldworkEnd{}, FieldworkEndObservation{
		FieldworkNumber: tracked.FieldworkNumber, RunID: tracked.RunID, Ended: ended,
	}), nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Under the records lock, record the claimed run's terminal state once and count it as ended."
type RecordFieldworkEnd struct {
	dex.StepDefaultsNoWaitFor[FieldworkEndObservation]
}

// GetStepOptions takes the same lock as the report RPC and loads the records.
func (RecordFieldworkEnd) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (RecordFieldworkEnd) Execute(ctx dex.Context, observed FieldworkEndObservation) (*dex.StepDecision, error) {
	record, found, err := loadFieldworkRecord(ctx, observed.FieldworkNumber)
	if err != nil {
		return nil, err
	}
	// Recheck under the lock: the close may have taken this run, and each run ends once.
	if !found || record.Status != FieldworkStarted || record.RunID != observed.RunID {
		return dex.GracefulComplete(nil), nil
	}
	ended := observed.Ended
	if ended.Status == dex.FlowCompleted.String() && record.ResponseCount != nil {
		// A report committed after the unlocked read still counts.
		ended.ResponseCount = record.ResponseCount
	}
	if err := FieldworkRecords.Set(ctx, observed.FieldworkNumber, ended); err != nil {
		return nil, err
	}
	if err := FieldworkEnded.Publish(ctx, observed.FieldworkNumber); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Wait until enough fieldwork has ended, then commit the stop list of every claimed fieldwork not yet ended."
type CloseSurveyStudy struct {
	dex.StepDefaults
}

// GetStepOptions takes the records lock, so no start or report changes a record while the study closes.
func (CloseSurveyStudy) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (CloseSurveyStudy) WaitFor(_ dex.Context, wait QuorumWait) (*dex.Wait, error) {
	return dex.Until(FieldworkEnded.ForN(wait.EndedNeeded)), nil
}

func (CloseSurveyStudy) Execute(ctx dex.Context, _ QuorumWait) (*dex.StepDecision, error) {
	numbers := FieldworkRecords.AllInstanceKeys(ctx)
	sort.Strings(numbers)
	stopList := FieldworkStopList{Items: []FieldworkStopItem{}}
	for _, number := range numbers {
		record, err := FieldworkRecords.Get(ctx, number)
		if err != nil {
			return nil, err
		}
		if record.Status == FieldworkPending {
			return nil, fmt.Errorf("fieldwork %s has no start decision", number)
		}
		if record.Status != FieldworkStarted {
			continue
		}
		// Committed before any stop: later reports and end records leave this run to the close.
		stopList.Items = append(stopList.Items, FieldworkStopItem{FieldworkNumber: number, Record: record})
		record.Status = FieldworkStopping
		if err := FieldworkRecords.Set(ctx, number, record); err != nil {
			return nil, err
		}
	}
	if len(stopList.Items) == 0 {
		report, err := buildClosedReport(ctx)
		if err != nil {
			return nil, err
		}
		return dex.ForceComplete(report), nil
	}
	return dex.GoTo(StopRemainingFieldwork{}, stopList), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Holding no lock, read each run on the stop list and stop it while it still runs."
type StopRemainingFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkStopList]
	getClient func() *dex.Client
}

// Execute takes no lock: the report RPC takes the records lock, so Client calls run outside it.
func (step StopRemainingFieldwork) Execute(ctx dex.Context, stopList FieldworkStopList) (*dex.StepDecision, error) {
	client := step.getClient()
	if client == nil {
		return nil, errClientUnavailable
	}
	outcomes := FieldworkStopList{Items: make([]FieldworkStopItem, 0, len(stopList.Items))}
	for _, item := range stopList.Items {
		number, record := item.FieldworkNumber, item.Record
		stopSource := fieldworkStopSource(ctx.FlowID(), record.RunID)
		// Read the claimed run first: stop only that run, and only while it still runs.
		current, ended, err := classifyStopListRun(ctx, client, number, record, stopSource)
		if err != nil {
			return nil, err
		}
		if !ended {
			// Still going: stop it so it stops paying respondents. A retried Execute stops it again.
			stopped, err := stopFieldworkRun(ctx, client, number, record.RunID, stopSource, "quick study closed")
			if err != nil {
				return nil, fmt.Errorf("stop fieldwork %s: %w", number, err)
			}
			if stopped {
				current = stoppedAtCloseRecord(record)
			} else {
				// The claimed run ended meanwhile, perhaps stopped by an earlier attempt: classify it the same way.
				if current, ended, err = classifyStopListRun(ctx, client, number, record, stopSource); err != nil {
					return nil, err
				}
				if !ended {
					return nil, fmt.Errorf("fieldwork %s ended; waiting for its outcome: %w", number, errClaimedRunNotVisible)
				}
			}
		}
		outcomes.Items = append(outcomes.Items, FieldworkStopItem{FieldworkNumber: number, Record: current})
	}
	return dex.GoTo(FinishSurveyStudy{}, outcomes), nil
}

// dex:group group-id:study group-label:"Study"
// dex:explanation text:"Under the records lock, record each stopped or ended run on the stop list and close with the report."
type FinishSurveyStudy struct {
	dex.StepDefaultsNoWaitFor[FieldworkStopList]
}

// GetStepOptions takes the records lock, so the outcomes and the report commit together.
func (FinishSurveyStudy) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:    []dex.AttributeLock{dex.LockAttribute(FieldworkRecordsLock)},
		ExecuteLoadAttributeMaps: []dex.AttributeDef{FieldworkRecords},
	}
}

func (FinishSurveyStudy) Execute(ctx dex.Context, outcomes FieldworkStopList) (*dex.StepDecision, error) {
	for _, item := range outcomes.Items {
		record, found, err := loadFieldworkRecord(ctx, item.FieldworkNumber)
		if err != nil {
			return nil, err
		}
		// Recheck: only the run this close put on the stop list takes the outcome.
		if !found || record.Status != FieldworkStopping || record.RunID != item.Record.RunID {
			continue
		}
		if err := FieldworkRecords.Set(ctx, item.FieldworkNumber, item.Record); err != nil {
			return nil, err
		}
	}
	report, err := buildClosedReport(ctx)
	if err != nil {
		return nil, err
	}
	// Every claimed fieldwork has ended or was asked to stop; the trackers have nothing left to do.
	return dex.ForceComplete(report), nil
}

// buildClosedReport writes and returns the final report from the records.
func buildClosedReport(ctx dex.Context) (StudyReport, error) {
	report, err := StudyReportAttribute.Get(ctx)
	if err != nil {
		return StudyReport{}, err
	}
	report.Closed = true
	report.EndedPanels = []EndedPanel{}
	report.StoppedFieldworkNumbers = []string{}
	report.RejectedFieldworkNumbers = []string{}
	numbers := FieldworkRecords.AllInstanceKeys(ctx)
	sort.Strings(numbers)
	for _, number := range numbers {
		record, err := FieldworkRecords.Get(ctx, number)
		if err != nil {
			return StudyReport{}, err
		}
		switch record.Status {
		case FieldworkRejected:
			report.RejectedFieldworkNumbers = append(report.RejectedFieldworkNumbers, number)
		case FieldworkStoppedAtClose:
			report.StoppedFieldworkNumbers = append(report.StoppedFieldworkNumbers, number)
		default:
			report.EndedPanels = append(report.EndedPanels, EndedPanel{
				PanelID: record.PanelID, FieldworkNumber: number, Status: record.Status,
				Failed: record.Status != dex.FlowCompleted.String(), ResponseCount: record.ResponseCount,
			})
		}
	}
	if err := StudyReportAttribute.Set(ctx, report); err != nil {
		return StudyReport{}, err
	}
	return report, nil
}

var _ dex.Flow = (*SurveyStudyFlow)(nil)
