package studies

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Controller is the minimal boundary that starts the Flows, triggers every user action and
// reads state. It holds no state of its own; every answer comes from Dex.
type Controller struct{ app *Application }

func NewController(app *Application) *Controller { return &Controller{app: app} }

// StudyState is what a researcher sees about a study that is still running.
type StudyState struct {
	Status     string            `json:"status"`
	Fieldworks []FieldworkRecord `json:"fieldworks"`
}

// FieldworkState is the state of one fieldwork.
type FieldworkState struct {
	Status  string            `json:"status"`
	Request FieldworkRequest  `json:"request"`
	Outcome *FieldworkOutcome `json:"outcome,omitempty"`
}

func requestFingerprint(value any) string {
	data, _ := json.Marshal(value)
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// StartStudy starts a study. Repeating the same request is accepted; a different request
// for the same study number is an error.
func (controller *Controller) StartStudy(ctx context.Context, request StudyRequest) error {
	if err := ValidateStudyRequest(request); err != nil {
		return err
	}
	return controller.start(ctx, controller.app.Study, StudyFlowID(request.StudyNumber), request)
}

// StartFieldwork starts one fieldwork directly, outside any study.
func (controller *Controller) StartFieldwork(ctx context.Context, request FieldworkRequest) error {
	if request.FieldworkNumber == "" || request.PanelID == "" {
		return errors.New("fieldwork number and panel are required")
	}
	request.StudyNumber = ""
	return controller.start(ctx, controller.app.Fieldwork, request.FieldworkNumber, request)
}

func (controller *Controller) start(ctx context.Context, flow dex.Flow, flowID string, input any) error {
	requestID := requestFingerprint(input)
	_, err := controller.app.client.StartFlow(ctx, flow, flowID, input, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var conflict *dex.FlowAlreadyStartedError
	if errors.As(err, &conflict) {
		return fmt.Errorf("%s already exists with a different request", flowID)
	}
	return err
}

// StopFieldwork stops a fieldwork by its number; it halts the panel fieldwork too.
func (controller *Controller) StopFieldwork(ctx context.Context, fieldworkNumber, reason string) (StopFieldworkResult, error) {
	var result StopFieldworkResult
	err := controller.app.client.InvokeRPC(ctx, fieldworkNumber, controller.app.Fieldwork.StopFieldworkForStudy,
		StopFieldworkRequest{Reason: &reason}, &result)
	return result, err
}

// GetStudyReport returns the report once the study has closed; ready is false before.
func (controller *Controller) GetStudyReport(ctx context.Context, studyNumber string) (report StudyReport, ready bool, err error) {
	read, err := controller.app.client.GetAttributes(ctx, StudyFlowID(studyNumber), dex.ReadAttribute(StudyReportAttr, &report))
	if err != nil {
		return StudyReport{}, false, err
	}
	return report, read.IsSet(StudyReportAttr), nil
}

// GetStudyState returns the status and fieldwork records of a study.
func (controller *Controller) GetStudyState(ctx context.Context, studyNumber string) (StudyState, error) {
	var status string
	var records map[string]FieldworkRecord
	_, err := controller.app.client.GetAttributes(ctx, StudyFlowID(studyNumber),
		dex.ReadAttribute(StudyStatus, &status), dex.ReadAttribute(StudyFieldworks, &records))
	if err != nil {
		return StudyState{}, err
	}
	state := StudyState{Status: status}
	for _, record := range records {
		state.Fieldworks = append(state.Fieldworks, record)
	}
	return state, nil
}

// GetFieldworkState returns the state of one fieldwork.
func (controller *Controller) GetFieldworkState(ctx context.Context, fieldworkNumber string) (FieldworkState, error) {
	var state FieldworkState
	var outcome FieldworkOutcome
	read, err := controller.app.client.GetAttributes(ctx, fieldworkNumber,
		dex.ReadAttribute(FieldworkStatus, &state.Status),
		dex.ReadAttribute(FieldworkRequestAttr, &state.Request),
		dex.ReadAttribute(FieldworkOutcomeAttr, &outcome))
	if err != nil {
		return FieldworkState{}, err
	}
	if read.IsSet(FieldworkOutcomeAttr) {
		state.Outcome = &outcome
	}
	return state, nil
}
