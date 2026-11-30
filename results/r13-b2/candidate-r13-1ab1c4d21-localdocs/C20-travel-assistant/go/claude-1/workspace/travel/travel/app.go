package travel

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// App is the worker plus the client API for every user action.
type App struct {
	flow         *TravelConversationFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

func FlowID(employee string) string { return "travel-" + employee }

func StartApp(dexAddress, servicesURL, cacheDir string) (*App, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewTravelConversationFlow(NewServices(servicesURL))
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
	a := &App{flow: flow, cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { a.workerResult <- worker.Start() }()
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(sctx); err != nil {
		return nil, errors.Join(err, a.Stop(context.Background()))
	}
	return a, nil
}

func (a *App) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.client.Close(), a.cache.Close())
}

// Start creates the employee's single conversation. Calling it again is a no-op.
func (a *App) Start(ctx context.Context, employee string) error {
	if employee == "" || strings.ContainsAny(employee, "/ ") {
		return errors.New("invalid employee id")
	}
	rid := "start-" + employee
	_, err := a.client.StartFlow(ctx, a.flow, FlowID(employee), StartInput{Employee: employee}, dex.StartFlowOptions{
		RequestID:      &rid,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		return nil
	}
	return err
}

// Send queues a message. msgID makes retries safe; empty means generate one.
func (a *App) Send(ctx context.Context, employee, msgID, text string) (string, error) {
	if msgID == "" {
		msgID = fmt.Sprintf("m-%d", time.Now().UnixNano())
	}
	err := a.client.InvokeRPCWithOptions(ctx, FlowID(employee), a.flow.SendMessage,
		QueuedMessage{ID: msgID, Text: text, SentAt: time.Now().UTC()}, nil,
		dex.RPCInvokeOptions{RequestID: &msgID})
	return msgID, err
}

// retryBusy retries an RPC that failed fast on a lock held by a step.
func retryBusy(ctx context.Context, fn func() error) error {
	delay := 20 * time.Millisecond
	for i := 0; ; i++ {
		err := fn()
		if err == nil || i >= 12 || !isLockConflict(err) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
		if delay < time.Second {
			delay *= 2
		}
	}
}

func isLockConflict(err error) bool {
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "lock")
}

// Stop ends the current answer (turnID 0) at once. An approved booking/cancellation still finishes.
func (a *App) StopAnswer(ctx context.Context, employee string, turnID int64) (StopOut, error) {
	var out StopOut
	rid := fmt.Sprintf("stop-%s-%d-%d", employee, turnID, time.Now().UnixNano())
	err := retryBusy(ctx, func() error {
		return a.client.InvokeRPCWithOptions(ctx, FlowID(employee), a.flow.StopAnswer, StopIn{TurnID: turnID}, &out,
			dex.RPCInvokeOptions{RequestID: &rid})
	})
	return out, err
}

// Decide answers an approval request for exactly the call the employee saw.
func (a *App) Decide(ctx context.Context, employee string, d Decision) error {
	rid := fmt.Sprintf("decide-%s-%s-%v", employee, d.CallID, d.Approved)
	return a.client.InvokeRPCWithOptions(ctx, FlowID(employee), a.flow.DecideToolCall, d, nil, dex.RPCInvokeOptions{RequestID: &rid})
}

func (a *App) SetModel(ctx context.Context, employee, model string) error {
	return a.client.InvokeRPC(ctx, FlowID(employee), a.flow.SetModel, model, nil)
}

// State is what a reloaded screen needs: pending approval, queued messages, model, turn, and the latest history page.
func (a *App) State(ctx context.Context, employee string) (View, error) {
	var v View
	err := a.client.InvokeRPC(ctx, FlowID(employee), a.flow.GetConversationView, nil, &v)
	return v, err
}

// HistoryPage returns up to limit messages with Seq < before (newest first); before<=0 starts at the newest.
// Next is the cursor for the following (older) page, 0 when none. Reads committed state without a Worker.
func (a *App) HistoryPage(ctx context.Context, employee string, before int64, limit int) ([]Message, int64, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var meta Meta
	if _, err := a.client.GetAttributes(ctx, FlowID(employee), dex.ReadAttribute(MetaAttr, &meta)); err != nil {
		return nil, 0, err
	}
	if before <= 0 || before > meta.NextSeq {
		before = meta.NextSeq
	}
	lo := before - int64(limit)
	if lo < 1 {
		lo = 1
	}
	n := int(before - lo)
	msgs := make([]Message, n)
	reads := make([]dex.AttributeRead, 0, n)
	for i := 0; i < n; i++ {
		seq := before - 1 - int64(i)
		reads = append(reads, dex.ReadAttributeMapInstance(HistoryMap, HistoryKey(seq), &msgs[i]))
	}
	if n > 0 {
		if _, err := a.client.GetAttributes(ctx, FlowID(employee), reads...); err != nil {
			return nil, 0, err
		}
	}
	next := lo
	if lo <= 1 {
		next = 0
	}
	return msgs, next, nil
}

// ReadLive long-polls the live answer stream after token ("" = start).
func (a *App) ReadLive(ctx context.Context, employee, token string) (StreamEvent, string, error) {
	var ev StreamEvent
	m, err := a.client.ReadStream(ctx, FlowID(employee), AnswerLive, token, &ev)
	return ev, m.ResumeToken, err
}
