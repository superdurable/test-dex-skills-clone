package survey

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Controller struct {
	client    *dex.Client
	registry  *dex.Registry
	cache     *blobcache.Cache
	studies   *StudyFlow
	fieldwork *FieldworkFlow
	address   string
}

func NewController(address, cacheDir string, panel *PanelService) (*Controller, error) {
	c := &Controller{address: address, fieldwork: &FieldworkFlow{panel: panel}}
	c.studies = &StudyFlow{client: func() *dex.Client { return c.client }, fieldwork: c.fieldwork}
	var err error
	c.registry, err = dex.NewRegistry([]dex.Flow{c.studies, c.fieldwork})
	if err != nil {
		return nil, err
	}
	c.cache, err = blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 128 << 20})
	if err != nil {
		return nil, err
	}
	c.client, err = dex.NewClient(c.registry, c.cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, c.cache.Close())
	}
	return c, nil
}

func (c *Controller) Close() error {
	return errors.Join(c.client.Close(), c.cache.Close())
}

func (c *Controller) RunWorker(ctx context.Context, ready func()) error {
	worker, err := dex.NewWorker(c.registry, c.cache, dex.WorkerOptions{
		FlowServiceAddress: c.address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	startup, cancelStartup := context.WithTimeout(ctx, 30*time.Second)
	defer cancelStartup()
	go func() {
		done <- worker.Start()
		cancelStartup()
	}()
	registrationErr := worker.WaitPullRegistered(startup)
	if registrationErr == nil {
		ready()
		select {
		case <-ctx.Done():
		case err := <-done:
			return err
		}
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	stopErr := worker.Stop(closeCtx)
	select {
	case err := <-done:
		if ctx.Err() != nil && errors.Is(registrationErr, context.Canceled) {
			registrationErr = nil
		}
		return errors.Join(registrationErr, stopErr, err)
	case <-closeCtx.Done():
		return errors.Join(registrationErr, stopErr, closeCtx.Err())
	}
}

type Acceptance struct {
	Number string `json:"number"`
	RunID  string `json:"run_id"`
}

func (c *Controller) StartStudy(ctx context.Context, input StudyInput) (Acceptance, error) {
	if err := input.Validate(); err != nil {
		return Acceptance{}, err
	}
	initial, err := dex.InitialAttribute(studyState, StudyState{Input: input, Status: Running})
	if err != nil {
		return Acceptance{}, err
	}
	key := requestKey("study", input)
	runID, err := c.client.StartFlow(ctx, c.studies, studyID(input.Number), input, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{initial},
		RequestID:      &key,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return Acceptance{Number: input.Number, RunID: runID}, err
}

func (c *Controller) Study(ctx context.Context, number string) (StudyView, error) {
	var view StudyView
	_, err := c.client.GetAttributes(ctx, studyID(number), dex.ReadAttribute(studyState, &view.StudyState))
	if err != nil {
		return StudyView{}, err
	}
	view.FieldworkNumbers = make(map[string]string, len(view.Input.Panels))
	for _, panel := range view.Input.Panels {
		view.FieldworkNumbers[panel] = fieldworkNumber(number, panel)
	}
	return view, nil
}

func (c *Controller) StartFieldwork(ctx context.Context, input FieldworkInput) (Acceptance, error) {
	if err := input.Validate(); err != nil {
		return Acceptance{}, err
	}
	runID, err := claimFieldwork(ctx, c.client, c.fieldwork, input)
	return Acceptance{Number: input.Number, RunID: runID}, err
}

func (c *Controller) Fieldwork(ctx context.Context, number string) (FieldworkState, error) {
	snapshot, err := c.currentFieldwork(ctx, number)
	return snapshot.state, err
}

func (c *Controller) currentFieldwork(ctx context.Context, number string) (fieldworkSnapshot, error) {
	snapshot, err := readFieldwork(ctx, c.client, number)
	if err != nil || snapshot.state.RunID != "" {
		return snapshot, err
	}
	// The run exists before BeginFieldwork has stamped the initial value.
	info, err := c.client.DescribeFlow(ctx, fieldworkID(number))
	if err != nil {
		return fieldworkSnapshot{}, err
	}
	snapshot, err = readFieldwork(ctx, c.client, number)
	if err == nil && snapshot.state.RunID == "" {
		snapshot.state.RunID = info.RunID
	}
	return snapshot, err
}

func (c *Controller) StopFieldwork(ctx context.Context, number string) (Acceptance, error) {
	snapshot, err := c.currentFieldwork(ctx, number)
	if err != nil {
		return Acceptance{}, err
	}
	err = stopFieldwork(ctx, c.client, c.fieldwork, number, snapshot.state.RunID)
	return Acceptance{Number: number, RunID: snapshot.state.RunID}, err
}

func (c *Controller) RetryFieldwork(ctx context.Context, number, previousRun string) (Acceptance, error) {
	snapshot, err := c.currentFieldwork(ctx, number)
	if err != nil {
		return Acceptance{}, err
	}
	if snapshot.attempt == requestKey("fieldwork-retry", []string{number, previousRun}) {
		return Acceptance{Number: number, RunID: snapshot.state.RunID}, nil
	}
	if snapshot.state.RunID != previousRun {
		return Acceptance{}, fmt.Errorf("fieldwork %q now has run %s", number, snapshot.state.RunID)
	}
	if !snapshot.state.Outcome.Terminal() {
		return Acceptance{}, fmt.Errorf("fieldwork %q is still %s", number, snapshot.state.Outcome.Status)
	}
	history := snapshot.history
	if history == nil {
		history = make(map[string]Outcome)
	}
	history[previousRun] = snapshot.state.Outcome
	runID, err := startFieldwork(ctx, c.client, c.fieldwork, snapshot.state.Input, previousRun, history)
	return Acceptance{Number: number, RunID: runID}, err
}
