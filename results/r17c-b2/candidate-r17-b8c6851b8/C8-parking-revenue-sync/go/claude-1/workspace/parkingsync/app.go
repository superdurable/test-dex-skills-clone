package parkingsync

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

// App wires the registry, Worker and Client.
type App struct {
	Flow         *ParkingSyncFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	Client       *dex.Client
	workerResult chan error
}

func StartApp(dexAddress, cacheDir string, ledger Ledger) (*App, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := NewParkingSyncFlow(ledger)
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: dexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: dexAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &App{Flow: flow, cache: cache, worker: worker, Client: client, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

func (a *App) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.Client.Close(), a.cache.Close())
}

func FlowID(agreementID string) string { return "parking-sync-" + agreementID }

// StartAgreement starts the agreement; repeating the call for the same agreement is a no-op.
func (a *App) StartAgreement(ctx context.Context, agreementID string, total int) error {
	if total < 1 {
		return errors.New("totalExports must be at least 1")
	}
	initial, err := dex.InitialAttribute(State, AgreementState{AgreementID: agreementID, Total: total, NextExport: 1})
	if err != nil {
		return err
	}
	_, err = a.Client.StartFlow(ctx, a.Flow, FlowID(agreementID), StartInput{Export: 1}, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{initial},
		RequestID:      ptr.Any("start-" + agreementID + "-" + strconv.Itoa(total)),
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return err
}

// invoke calls an RPC and retries a lock conflict (the call ran no handler) with backoff.
// All tries share one request ID, so the change is applied at most once.
func (a *App) invoke(ctx context.Context, agreementID string, method any, input any, opts dex.RPCInvokeOptions) error {
	opts.RequestID = ptr.Any(uuid.NewString())
	for delay := 100 * time.Millisecond; ; delay = min(delay*2, 2*time.Second) {
		err := a.Client.InvokeRPCWithOptions(ctx, FlowID(agreementID), method, input, nil, opts)
		var conflict *dex.RPCLockConflictError
		if !errors.As(err, &conflict) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(delay):
		}
	}
}

func (a *App) ExportNow(ctx context.Context, agreementID string) error {
	return a.invoke(ctx, agreementID, a.Flow.RequestExportNow, nil, dex.RPCInvokeOptions{})
}

func (a *App) SkipNextExport(ctx context.Context, agreementID string) error {
	return a.invoke(ctx, agreementID, a.Flow.RequestSkipNextExport, nil, dex.RPCInvokeOptions{})
}

// Decide retries or skips one failed export (DecisionRetry / DecisionSkip).
func (a *App) Decide(ctx context.Context, agreementID string, export int, decision string) error {
	return a.invoke(ctx, agreementID, a.Flow.DecideFailedExport,
		DecisionRequest{Export: export, Decision: decision}, DecideOptions(export))
}

func (a *App) Get(ctx context.Context, agreementID string) (AgreementView, error) {
	var view AgreementView
	err := a.Client.InvokeRPC(ctx, FlowID(agreementID), a.Flow.GetAgreement, nil, &view)
	return view, err
}
