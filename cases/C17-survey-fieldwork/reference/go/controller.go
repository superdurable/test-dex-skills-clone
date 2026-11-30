package surveyfieldwork

import (
	"context"
	"errors"
	"fmt"
	"os"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ErrStudyConflict means the study number already belongs to a different study request.
var ErrStudyConflict = errors.New("study number already used by a different study")

// ErrFieldworkConflict means the fieldwork number already belongs to a different fieldwork request.
var ErrFieldworkConflict = errors.New("fieldwork number already used by a different request")

// SurveyStudyController starts studies and reads their reports. It also starts, looks up, and
// stops one fieldwork by its number, as the other teams do in their own system.
type SurveyStudyController struct {
	client    *dex.Client
	study     *SurveyStudyFlow
	fieldwork *FieldworkFlow
}

// FieldworkView is what the fieldwork team sees when it looks up one fieldwork by its number.
type FieldworkView struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	Status          string `json:"status"`
	ResponseCount   *int   `json:"responseCount,omitempty"`
}

// StudyFlowID returns the Flow ID of one study.
func StudyFlowID(studyNumber string) string {
	return "study-" + studyNumber
}

// StartStudy starts one run per study number; a retry of the same request starts nothing new.
func (controller *SurveyStudyController) StartStudy(ctx context.Context, study SurveyStudy) (string, error) {
	if len(study.PanelIDs) < MinPanels || len(study.PanelIDs) > MaxPanels {
		return "", fmt.Errorf("a study needs %d to %d panels", MinPanels, MaxPanels)
	}
	flowID := StudyFlowID(study.StudyNumber)
	requestID, err := requestIDOf("start-study", study)
	if err != nil {
		return "", err
	}
	_, err = controller.client.StartFlow(ctx, controller.study, flowID, study, dex.StartFlowOptions{
		IDReusePolicy:  dex.IDReuseDisallow,
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return "", ErrStudyConflict
	}
	if err != nil {
		return "", err
	}
	return flowID, nil
}

// ReadReport reads the report as it stands now; it is final once Closed is true.
func (controller *SurveyStudyController) ReadReport(ctx context.Context, studyNumber string) (StudyReport, error) {
	var report StudyReport
	_, err := controller.client.GetAttributes(ctx, StudyFlowID(studyNumber),
		dex.ReadAttribute(StudyReportAttribute, &report))
	return report, err
}

// ReadFinalReport waits until the study closes, then reads its final report.
func (controller *SurveyStudyController) ReadFinalReport(ctx context.Context, studyNumber string) (StudyReport, error) {
	if _, err := controller.client.WaitForFlow(ctx, StudyFlowID(studyNumber), dex.WaitForFlowOptions{}); err != nil {
		return StudyReport{}, err
	}
	return controller.ReadReport(ctx, studyNumber)
}

// StartFieldworkDirectly is how another team starts fieldwork under its own number, with the same 30-day limit.
// No study tracks it, so it reports to nobody.
func (controller *SurveyStudyController) StartFieldworkDirectly(
	ctx context.Context, fieldworkNumber, questionnaire, panelID string,
) error {
	request := FieldworkRequest{FieldworkNumber: fieldworkNumber, Questionnaire: questionnaire, PanelID: panelID}
	requestID, err := fieldworkStartRequestID(request)
	if err != nil {
		return err
	}
	_, err = startFieldworkRun(ctx, controller.client, controller.fieldwork, request, requestID, dex.IDReuseDisallow)
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return ErrFieldworkConflict
	}
	return err
}

// LookUpFieldwork shows the latest run of one fieldwork number, as the fieldwork team sees it.
func (controller *SurveyStudyController) LookUpFieldwork(ctx context.Context, fieldworkNumber string) (FieldworkView, error) {
	info, err := controller.client.DescribeFlow(ctx, fieldworkNumber)
	if err != nil {
		return FieldworkView{}, err
	}
	if info.FlowType != fieldworkFlowType {
		return FieldworkView{}, fmt.Errorf("%s is not a fieldwork number", fieldworkNumber)
	}
	view := FieldworkView{FieldworkNumber: fieldworkNumber, Status: info.Status.String()}
	if info.Status != dex.FlowCompleted {
		return view, nil
	}
	var count int64
	read, err := controller.client.GetAttributes(ctx, fieldworkNumber,
		dex.ReadAttribute(FieldworkResponseCountAttribute, &count))
	if err != nil {
		return FieldworkView{}, err
	}
	if read.IsSet(FieldworkResponseCountAttribute) {
		responseCount := int(count)
		view.ResponseCount = &responseCount
	}
	return view, nil
}

// StopFieldwork stops the latest run of one fieldwork number, as the fieldwork team does.
// A study that claimed that run records it as canceled at its next reconcile read.
func (controller *SurveyStudyController) StopFieldwork(ctx context.Context, fieldworkNumber string) error {
	return controller.client.StopFlow(ctx, fieldworkNumber,
		dex.StopOptions{Type: dex.CancelFlow, Reason: "stopped by the fieldwork team"})
}

// OpenSurveyStudyController builds both Flows, their Registry, a blob cache, and a Client.
func OpenSurveyStudyController() (*SurveyStudyController, func() error, error) {
	var client *dex.Client
	// Both Flows reach the Client lazily; it exists before any Step runs.
	getClient := func() *dex.Client { return client }
	fieldwork := NewFieldworkFlow(FakePanelService{}, getClient)
	study := NewSurveyStudyFlow(fieldwork, getClient, DefaultTrackingIntervals)
	registry, err := dex.NewRegistry([]dex.Flow{fieldwork, study})
	if err != nil {
		return nil, nil, err
	}
	directory := ".dex-blob-cache/survey-study"
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 28})
	if err != nil {
		return nil, nil, err
	}
	address := os.Getenv("DEX_SERVER_ADDRESS")
	if address == "" {
		address = "127.0.0.1:8801"
	}
	client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	closeAll := func() error { return errors.Join(client.Close(), cache.Close()) }
	return &SurveyStudyController{client: client, study: study, fieldwork: fieldwork}, closeAll, nil
}

// RunDemo starts a full and a quick study over the same panels and prints both final reports.
func RunDemo(ctx context.Context) error {
	controller, closeAll, err := OpenSurveyStudyController()
	if err != nil {
		return err
	}
	defer func() { _ = closeAll() }()
	panelIDs := []string{"north", "south", "east", "west", "central-closed"}
	for _, study := range []SurveyStudy{
		{StudyNumber: "S-1001", Questionnaire: "Q-commute", Kind: StudyKindFull, PanelIDs: panelIDs},
		{StudyNumber: "S-1002", Questionnaire: "Q-commute", Kind: StudyKindQuick, PanelIDs: panelIDs},
	} {
		if _, err := controller.StartStudy(ctx, study); err != nil {
			return err
		}
	}
	view, err := controller.LookUpFieldwork(ctx, FieldworkNumber("S-1001", "north"))
	if err != nil {
		return err
	}
	fmt.Printf("fieldwork lookup: %+v\n", view)
	for _, studyNumber := range []string{"S-1001", "S-1002"} {
		report, err := controller.ReadFinalReport(ctx, studyNumber)
		if err != nil {
			return err
		}
		fmt.Printf("study %s report: %+v\n", studyNumber, report)
	}
	return nil
}
