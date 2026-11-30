package surveyfieldwork

import (
	"errors"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Search index keys of the two indexed fieldwork Attributes.
const (
	responseCountIndexKey = "int1"
	assignmentKeyIndexKey = "keyword1"
	stopSourceIndexKey    = "keyword2"
)

// FieldworkStopSourceAttribute is the stop Request ID of the study that stopped this run.
// It is indexed, so a retried close still finds the runs it stopped by run ID.
//
// dex:indexed-attribute attribute-key:fieldworkStopSource index-key:keyword2 index-type:keyword value-type:string description:"Stop Request ID of the study that stopped this run"
var FieldworkStopSourceAttribute = dex.DefineAttribute[string]("fieldworkStopSource",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: stopSourceIndexKey}))

// FieldworkResponseCountAttribute is the committed response count of a completed fieldwork.
// It is indexed, so a study reads the count of the exact run it claimed through search.
//
// dex:indexed-attribute attribute-key:fieldworkResponseCount index-key:int1 index-type:int value-type:int64 description:"Response count of a completed fieldwork run"
var FieldworkResponseCountAttribute = dex.DefineAttribute[int64]("fieldworkResponseCount",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexInt, IndexKey: responseCountIndexKey}))

// FieldworkAssignmentKeyAttribute is the fieldwork's business identity, written with its start.
// It is indexed, so a study checks the exact run before it claims a run another start created.
//
// dex:indexed-attribute attribute-key:fieldworkAssignmentKey index-key:keyword1 index-type:keyword value-type:string description:"Business identity of the fieldwork request"
var FieldworkAssignmentKeyAttribute = dex.DefineAttribute[string]("fieldworkAssignmentKey",
	dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: assignmentKeyIndexKey}))

var errClientUnavailable = errors.New("surveyfieldwork: Dex Client is not ready")

// FieldworkFlow is fieldwork on one panel: a top-level Flow whose Flow ID is its fieldwork number,
// so the fieldwork team looks it up, retries it, and stops it by that number.
type FieldworkFlow struct {
	dex.FlowDefaults
	panels    PanelService
	getClient func() *dex.Client
}

// NewFieldworkFlow returns the fieldwork Flow; getClient may return nil until bootstrap completes.
func NewFieldworkFlow(panels PanelService, getClient func() *dex.Client) *FieldworkFlow {
	return &FieldworkFlow{panels: panels, getClient: getClient}
}

func (flow *FieldworkFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(RunFieldwork{panels: flow.panels}),
		dex.DefineStep(ReportFieldworkResult{getClient: flow.getClient}),
		dex.DefineStep(EndStoppedFieldwork{}),
	}
}

func (flow *FieldworkFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.StopFieldworkRun, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*FieldworkFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			FieldworkResponseCountAttribute, FieldworkAssignmentKeyAttribute, FieldworkStopSourceAttribute,
		},
	}
}

// StopFieldworkRun ends this run through its own Steps when request.RunID names it.
// It returns true when it stopped this run, and false for a request meant for another run of
// the same fieldwork number, which it leaves untouched.
func (*FieldworkFlow) StopFieldworkRun(ctx dex.Context, request StopFieldworkRequest) (*dex.RPCResult[bool], error) {
	if ctx.RunID() != request.RunID {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	// Committed with the stop, so the study can tell this stop from an independent failure.
	if err := FieldworkStopSourceAttribute.Set(ctx, request.StopSource); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{
		Output:         true,
		NextSteps:      []dex.StepMovement{dex.MovementOf(EndStoppedFieldwork{}, request.Reason)},
		CancelingSteps: []dex.StepSelector{RunFieldwork{}, ReportFieldworkResult{}},
	}, nil
}

// GetDexSummary shows the committed response count, or no fields before it exists.
// It returns an error when the count cannot be read.
func (*FieldworkFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	count, err := FieldworkResponseCountAttribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"responseCount": count}}, nil
}

// GetDexDisplay shows no fields; the summary has the response count.
func (*FieldworkFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service for the panel's response count and commit it."
type RunFieldwork struct {
	dex.StepDefaultsNoWaitFor[FieldworkRequest]
	panels PanelService
}

// GetStepOptions retries the panel call; after the last attempt the fieldwork Flow fails.
// SYNC stores the count before the report Step starts.
func (RunFieldwork) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:      &dex.RetryPolicy{InitialInterval: time.Minute, MaximumAttempts: 5},
		ExecuteDurability: dex.StepDurabilitySync,
	}
}

func (step RunFieldwork) Execute(ctx dex.Context, request FieldworkRequest) (*dex.StepDecision, error) {
	responseCount, err := step.panels.CollectResponseCount(request)
	if err != nil {
		return nil, err
	}
	if err := FieldworkResponseCountAttribute.Set(ctx, int64(responseCount)); err != nil {
		return nil, err
	}
	result := FieldworkResult{
		FieldworkNumber: request.FieldworkNumber, PanelID: request.PanelID, ResponseCount: responseCount,
	}
	return dex.GoTo(ReportFieldworkResult{}, PendingFieldworkReport{StudyFlowID: request.StudyFlowID, Result: result}), nil
}

// PendingFieldworkReport is the result a fieldwork still has to send to its study.
type PendingFieldworkReport struct {
	StudyFlowID string          `json:"studyFlowId,omitempty"`
	Result      FieldworkResult `json:"result"`
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Report the response count to the study that started this fieldwork, then end with it."
type ReportFieldworkResult struct {
	dex.StepDefaultsNoWaitFor[PendingFieldworkReport]
	getClient func() *dex.Client
}

// GetStepOptions keeps the report SYNC, like the Step that stores the count.
func (ReportFieldworkResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteDurability: dex.StepDurabilitySync}
}

func (step ReportFieldworkResult) Execute(ctx dex.Context, pending PendingFieldworkReport) (*dex.StepDecision, error) {
	if pending.StudyFlowID == "" {
		return dex.GracefulComplete(pending.Result), nil
	}
	client := step.getClient()
	if client == nil {
		return nil, errClientUnavailable
	}
	// This run has not completed yet, so the study treats the report as a cache and a wake-up.
	report := FieldworkReport{
		FieldworkNumber: pending.Result.FieldworkNumber, RunID: ctx.RunID(), ResponseCount: pending.Result.ResponseCount,
	}
	// Stable per fieldwork run, so a retried report changes the study once.
	requestID := "report:" + ctx.FlowID() + ":" + ctx.RunID()
	err := client.InvokeRPCWithOptions(ctx, pending.StudyFlowID, (&SurveyStudyFlow{}).RecordFieldworkResult,
		report, nil, dex.RPCInvokeOptions{RequestID: &requestID})
	// A closed or closing study ends the attempts; the count stays readable through the Client.
	var notFound *dex.FlowNotFoundError
	var notActive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if err != nil && !errors.As(err, &notFound) && !errors.As(err, &notActive) && !errors.As(err, &closing) {
		return nil, err
	}
	return dex.GracefulComplete(pending.Result), nil
}

// dex:group group-id:stop group-label:"Stopped by the study"
// dex:explanation text:"End this fieldwork run because the study that started it closed and stopped it."
type EndStoppedFieldwork struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (EndStoppedFieldwork) Execute(_ dex.Context, reason string) (*dex.StepDecision, error) {
	return dex.ForceFail("stopped: " + reason), nil
}

var _ dex.Flow = (*FieldworkFlow)(nil)
