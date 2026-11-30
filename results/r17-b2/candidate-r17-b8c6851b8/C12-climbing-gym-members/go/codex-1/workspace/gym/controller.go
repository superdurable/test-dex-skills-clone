package gym

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const taskQueue = "climbing-gym"

// Controller is a desk client. Multiple controllers can use the same Worker.
type Controller struct {
	client *dex.Client
	flow   *GymFlow
	cache  *blobcache.Cache
}

// ConnectController creates a desk client without opening the records or starting a Worker.
func ConnectController(address, cacheDir string) (*Controller, error) {
	controller, _, err := newController(address, cacheDir, &GymFlow{})
	return controller, err
}

func newController(address, cacheDir string, flow *GymFlow) (*Controller, *dex.Registry, error) {
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 128 << 20})
	if err != nil {
		return nil, nil, err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, nil, errors.Join(err, cache.Close())
	}
	return &Controller{client: client, flow: flow, cache: cache}, registry, nil
}

func (c *Controller) Close() error {
	return errors.Join(c.client.Close(), c.cache.Close())
}

// Application runs the Worker and provides a Controller using the same registry and cache.
type Application struct {
	*Controller
	worker       *dex.Worker
	workerResult chan error
	store        *Store
}

func StartApplication(ctx context.Context, address, stateDir string) (*Application, error) {
	if err := os.MkdirAll(stateDir, 0700); err != nil {
		return nil, err
	}
	store, err := openStore(filepath.Join(stateDir, "records"))
	if err != nil {
		return nil, err
	}
	controller, registry, err := newController(address, filepath.Join(stateDir, "cache"), &GymFlow{store: store})
	if err != nil {
		return nil, errors.Join(err, store.db.Close())
	}
	worker, err := dex.NewWorker(registry, controller.cache, dex.WorkerOptions{
		FlowServiceAddress: address,
		Pull:               &dex.PullWorkerOptions{TaskQueue: taskQueue, MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, controller.Close(), store.db.Close())
	}
	app := &Application{
		Controller: controller, worker: worker, workerResult: make(chan error, 1), store: store,
	}
	go func() { app.workerResult <- worker.Start() }()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return nil, errors.Join(err, app.Shutdown(cleanup))
	}
	return app, nil
}

func (a *Application) Shutdown(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	workerErr := <-a.workerResult
	return errors.Join(stopErr, workerErr, a.Controller.Close(), a.store.db.Close())
}

type GymRun struct {
	FlowID string `json:"flow_id"`
	RunID  string `json:"run_id"`
}

// OpenGym returns the run handle even if waiting for readiness fails. Reuse the
// same operation ID when retrying the same logical opening.
func (c *Controller) OpenGym(ctx context.Context, gymID, operationID string) (GymRun, error) {
	id, err := flowID(gymID)
	if err != nil {
		return GymRun{}, err
	}
	if err := validateOperation(operationID); err != nil {
		return GymRun{}, err
	}
	runID, err := c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{
		RequestID:      &operationID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseAllowIfNotRunning,
		TaskQueue:      taskQueue,
	})
	if err != nil {
		return GymRun{}, err
	}
	run := GymRun{FlowID: id, RunID: runID}
	var ready bool
	if err := c.client.WaitForAttributeMatch(ctx, id, gymReady, dex.AttributeMatchEqual(true), &ready, dex.WaitForAttributeOptions{}); err != nil {
		return run, err
	}
	if _, err := c.client.GetFlowRunAttributes(ctx, id, runID, dex.ReadAttribute(gymReady, &ready)); err != nil {
		return run, err
	}
	if !ready {
		return run, ErrGymUnavailable
	}
	return run, nil
}

func (c *Controller) Status(ctx context.Context, run GymRun) (dex.FlowInfo, error) {
	if err := run.validate(); err != nil {
		return dex.FlowInfo{}, err
	}
	return c.client.DescribeFlowRun(ctx, run.FlowID, run.RunID)
}

func (c *Controller) CloseGym(ctx context.Context, run GymRun) error {
	if err := run.validate(); err != nil {
		return err
	}
	id := "close-gym"
	options := dex.RPCInvokeOptions{RunID: run.RunID, RequestID: &id}
	if err := c.client.InvokeRPCWithOptions(ctx, run.FlowID, c.flow.RequestClosure, nil, nil, options); err != nil {
		var closed *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if !errors.As(err, &closed) && !errors.As(err, &closing) {
			return err
		}
	}
	result, err := c.client.WaitForFlow(ctx, run.FlowID, dex.WaitForFlowOptions{RunID: run.RunID})
	if err != nil {
		return err
	}
	if result.Status != dex.FlowCompleted {
		return fmt.Errorf("gym run ended with %v: %s", result.Status, result.ErrorMessage)
	}
	return nil
}

func (c *Controller) RegisterMember(ctx context.Context, run GymRun, registration Registration) (Member, error) {
	return invoke(ctx, c, run, c.flow.RegisterMember, registration)
}

func (c *Controller) GetMember(ctx context.Context, run GymRun, card string) (Member, error) {
	return invoke(ctx, c, run, c.flow.GetMember, card)
}

func (c *Controller) UpdateMember(ctx context.Context, run GymRun, update Update) (Member, error) {
	return invoke(ctx, c, run, c.flow.UpdateMember, update)
}

func (c *Controller) RecordCheckIn(ctx context.Context, run GymRun, visit Visit) (CheckIn, error) {
	return invoke(ctx, c, run, c.flow.RecordCheckIn, visit)
}

func (c *Controller) ListCheckIns(ctx context.Context, run GymRun, cursor string) (Page, error) {
	return invoke(ctx, c, run, c.flow.ListCheckIns, cursor)
}

func (run GymRun) validate() error {
	if run.FlowID == "" || run.RunID == "" {
		return errors.New("an explicit gym Flow ID and Run ID are required")
	}
	return nil
}

func invoke[I, O any](ctx context.Context, c *Controller, run GymRun, handler dex.RPC[I, Result[O]], input I) (O, error) {
	var output Result[O]
	if err := run.validate(); err != nil {
		return output.Value, err
	}
	if err := c.client.InvokeRPCWithOptions(ctx, run.FlowID, handler, input, &output, dex.RPCInvokeOptions{RunID: run.RunID}); err != nil {
		return output.Value, err
	}
	return output.Unwrap()
}
