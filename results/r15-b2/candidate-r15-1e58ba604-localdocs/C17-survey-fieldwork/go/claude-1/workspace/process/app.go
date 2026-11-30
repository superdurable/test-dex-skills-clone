package process

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// App wires the Dex Worker and Client for the fieldwork and study Flows.
type App struct {
	panel     *PanelClient
	cache     *blobcache.Cache
	worker    *dex.Worker
	client    *dex.Client
	fieldwork *FieldworkFlow
	study     *StudyFlow
	result    chan error
}

// StartApp starts the Worker and returns once it is registered with Dex.
func StartApp(serverAddress, panelURL, cacheDir string) (*App, error) {
	a := &App{panel: NewPanelClient(panelURL), result: make(chan error, 1)}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	a.cache = cache
	a.fieldwork = NewFieldworkFlow(a.panel)
	a.study = NewStudyFlow(func() FieldworkAPI { return a })
	registry, err := dex.NewRegistry([]dex.Flow{a.fieldwork, a.study})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	a.client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: serverAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	a.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: serverAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, a.client.Close(), cache.Close())
	}
	go func() { a.result <- a.worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := a.worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, a.Stop(context.Background()))
	}
	return a, nil
}

func (a *App) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.result:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.client.Close(), a.cache.Close())
}

// ---- fieldwork ----

// StartFieldwork starts the fieldwork job, or joins the running one with the
// same fieldwork number. An empty requestID makes every call a new request.
func (a *App) StartFieldwork(ctx context.Context, in FieldworkInput, requestID string) (string, error) {
	initial, err := dex.InitialAttribute(FieldworkInputAttr, in)
	if err != nil {
		return "", err
	}
	timeout := FieldworkLifetime
	opts := dex.StartFlowOptions{
		Timeout:        &timeout,
		TimeoutPolicy:  dex.TimeoutHandler,
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		Attributes:     []dex.InitialAttributeDef{initial},
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	}
	if requestID != "" {
		opts.RequestID = &requestID
	}
	runID, err := a.client.StartFlow(ctx, a.fieldwork, in.FieldworkNumber, in, opts)
	var already *dex.FlowAlreadyStartedError
	if !errors.As(err, &already) {
		return runID, err
	}
	// Someone else's run is going: join it when it is the same fieldwork.
	info, err := a.client.DescribeFlow(ctx, in.FieldworkNumber)
	if err != nil {
		return "", err
	}
	if info.Status != dex.FlowRunning {
		return "", fmt.Errorf("fieldwork %s changed while joining; retry", in.FieldworkNumber)
	}
	var have FieldworkInput
	if _, err := a.client.GetAttributes(ctx, in.FieldworkNumber, dex.ReadAttribute(FieldworkInputAttr, &have)); err != nil {
		return "", err
	}
	if have.PanelID != in.PanelID || have.Questionnaire != in.Questionnaire {
		return "", &FieldworkConflictError{Msg: fmt.Sprintf("fieldwork number %s is already running for panel %q and another questionnaire", in.FieldworkNumber, have.PanelID)}
	}
	return info.RunID, nil
}

// ReadFieldwork reads the latest run of a fieldwork. With runID set it tells
// whether that run was replaced by a newer one.
func (a *App) ReadFieldwork(ctx context.Context, fw, runID string) (FieldworkView, error) {
	view := FieldworkView{FieldworkNumber: fw}
	info, err := a.client.DescribeFlow(ctx, fw)
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		view.FlowStatus = "not_found"
		return view, nil
	}
	if err != nil {
		return view, err
	}
	view.RunID, view.FlowStatus, view.Open = info.RunID, info.Status.String(), info.Status == dex.FlowRunning
	var in FieldworkInput
	var st FieldworkState
	if _, err := a.client.GetAttributes(ctx, fw, dex.ReadAttribute(FieldworkInputAttr, &in), dex.ReadAttribute(FieldworkStateAttr, &st)); err != nil {
		if errors.As(err, &nf) {
			view.FlowStatus = "not_found"
			return view, nil
		}
		return view, err
	}
	view.PanelID, view.Questionnaire, view.State = in.PanelID, in.Questionnaire, st
	if runID != "" && info.RunID != runID && !view.Open {
		view.Superseded = true
	}
	if runID != "" && info.RunID != runID && view.Open {
		// Our run ended and a newer one runs; the older result is unreadable.
		view.Superseded, view.Open = true, false
	}
	return view, nil
}

// StopFieldwork stops fieldwork by its number. Fieldwork that already ended is
// left as it is; a stop for fieldwork not yet started is held by the panel service.
func (a *App) StopFieldwork(ctx context.Context, fw string) (PanelStatus, error) {
	var out PanelStatus
	err := a.client.InvokeRPC(ctx, fw, a.fieldwork.StopFieldwork, StopFieldworkInput{}, &out)
	if err == nil {
		return out, nil
	}
	var notActive *dex.FlowNotActiveOrNotFoundError
	var closing *dex.FlowClosingError
	if !errors.As(err, &notActive) && !errors.As(err, &closing) {
		return out, err
	}
	view, verr := a.ReadFieldwork(ctx, fw, "")
	if verr != nil {
		return out, verr
	}
	if view.FlowStatus == "not_found" {
		return a.panel.Stop(ctx, fw)
	}
	if view.Open { // closing right now
		return PanelStatus{FieldworkNumber: fw, Status: StatusRunning}, fmt.Errorf("fieldwork %s is closing; retry", fw)
	}
	return PanelStatus{FieldworkNumber: fw, PanelID: view.PanelID, Status: view.State.Status, ResponseCount: view.State.ResponseCount}, nil
}

// ---- study ----

// StartStudy starts a study; the study number is its identity, so repeating the
// same request is safe.
func (a *App) StartStudy(ctx context.Context, in StudyInput) (string, error) {
	if err := in.Validate(); err != nil {
		return "", err
	}
	initial, err := dex.InitialAttribute(StudyInputAttr, in)
	if err != nil {
		return "", err
	}
	status, err := dex.InitialAttribute(StudyStatusAttr, "starting")
	if err != nil {
		return "", err
	}
	timeout := StudyTimeout
	reqID := "start-study-" + in.StudyNumber
	return a.client.StartFlow(ctx, a.study, StudyFlowID(in.StudyNumber), in, dex.StartFlowOptions{
		Timeout:        &timeout,
		TimeoutPolicy:  dex.TimeoutFail,
		Attributes:     []dex.InitialAttributeDef{initial, status},
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
}

type StudyView struct {
	StudyNumber string        `json:"studyNumber"`
	RunID       string        `json:"runId"`
	FlowStatus  string        `json:"flowStatus"`
	Status      string        `json:"status"`
	Input       StudyInput    `json:"input"`
	Panels      []PanelRecord `json:"panels"`
	Report      *StudyReport  `json:"report,omitempty"`
}

// ReadStudy returns false when there is no such study.
func (a *App) ReadStudy(ctx context.Context, studyNumber string) (*StudyView, bool, error) {
	id := StudyFlowID(studyNumber)
	info, err := a.client.DescribeFlow(ctx, id)
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	v := &StudyView{StudyNumber: studyNumber, RunID: info.RunID, FlowStatus: info.Status.String()}
	var report StudyReport
	res, err := a.client.GetAttributes(ctx, id,
		dex.ReadAttribute(StudyInputAttr, &v.Input), dex.ReadAttribute(StudyStatusAttr, &v.Status),
		dex.ReadAttribute(PanelsAttr, &v.Panels), dex.ReadAttribute(ReportAttr, &report))
	if errors.As(err, &nf) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if res.IsSet(ReportAttr) {
		v.Report = &report
	}
	return v, true, nil
}
