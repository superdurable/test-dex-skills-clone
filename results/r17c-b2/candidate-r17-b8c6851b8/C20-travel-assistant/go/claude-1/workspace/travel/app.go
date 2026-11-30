package travel

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// App is the Worker and Client of the travel assistant.
type App struct {
	Flow         *ConversationFlow
	Client       *dex.Client
	cache        *blobcache.Cache
	worker       *dex.Worker
	workerResult chan error
}

// StartApp starts the Worker and the Client against a Dex Server.
func StartApp(dexAddress, cacheDir, servicesURL string) (*App, error) {
	if servicesURL == "" {
		return nil, errors.New("DEX_TEST_SERVICES_URL is not set")
	}
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	flow := NewConversationFlow(NewServices(servicesURL))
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
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	a := &App{Flow: flow, Client: client, cache: cache, worker: worker, workerResult: make(chan error, 1)}
	go func() { a.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, a.Stop(context.Background()))
	}
	return a, nil
}

// Stop drains the Worker, then closes the Client and the cache.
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

// Start starts the employee's conversation; repeating it is harmless.
func (a *App) Start(ctx context.Context, employee string) (string, error) {
	reqID := "start-" + employee
	return a.Client.StartFlow(ctx, a.Flow, FlowIDFor(employee), StartInput{Employee: employee}, dex.StartFlowOptions{
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
}

// Send queues a message. id may be empty.
func (a *App) Send(ctx context.Context, employee, id, text string) (SendOutput, error) {
	if id == "" {
		id = fmt.Sprintf("m-%d", time.Now().UnixNano())
	}
	var out SendOutput
	err := a.Client.InvokeRPC(ctx, FlowIDFor(employee), a.Flow.SendMessage, SendInput{ID: id, Text: text}, &out)
	return out, err
}

// Stop ends the current answer.
func (a *App) StopAnswer(ctx context.Context, employee string, turn int64) (StopOutput, error) {
	var out StopOutput
	err := a.Client.InvokeRPC(ctx, FlowIDFor(employee), a.Flow.StopAnswer, StopInput{Turn: turn}, &out)
	return out, err
}

// Decide approves or declines the pending request.
func (a *App) Decide(ctx context.Context, employee, callID string, approve bool) (ApprovalOutput, error) {
	var out ApprovalOutput
	err := a.Client.InvokeRPC(ctx, FlowIDFor(employee), a.Flow.DecideApproval, ApprovalInput{CallID: callID, Approve: approve}, &out)
	return out, err
}

// SetModel switches the model for later answers.
func (a *App) SetModel(ctx context.Context, employee, model string) (ModelInput, error) {
	var out ModelInput
	err := a.Client.InvokeRPC(ctx, FlowIDFor(employee), a.Flow.SetModel, ModelInput{Model: model}, &out)
	return out, err
}

// State reads what a reloaded screen needs.
func (a *App) State(ctx context.Context, employee string) (State, error) {
	var out State
	err := a.Client.InvokeRPC(ctx, FlowIDFor(employee), a.Flow.GetConversationState, nil, &out)
	return out, err
}

// HistoryPage is one page of the saved history, newest first.
type HistoryPage struct {
	Messages []Message `json:"messages"`
	// NextBefore is the cursor for the next (older) page; 0 when there is none.
	NextBefore int64 `json:"nextBefore"`
	Total      int64 `json:"total"`
}

// History reads messages with Seq < before (0 = from the newest), newest first.
func (a *App) History(ctx context.Context, employee string, before int64, limit int) (HistoryPage, error) {
	if limit <= 0 || limit > MaxPageSize {
		limit = MaxPageSize
	}
	var meta HistoryMeta
	res, err := a.Client.GetAttributes(ctx, FlowIDFor(employee), dex.ReadAttribute(Meta, &meta))
	if err != nil {
		return HistoryPage{}, err
	}
	_ = res
	total := meta.NextSeq - 1
	if before <= 0 || before > total+1 {
		before = total + 1
	}
	lo := before - int64(limit)
	if lo < 1 {
		lo = 1
	}
	n := int(before - lo)
	page := HistoryPage{Messages: []Message{}, Total: total}
	if n <= 0 {
		return page, nil
	}
	msgs := make([]Message, n)
	reads := make([]dex.AttributeRead, n)
	for i := 0; i < n; i++ {
		seq := before - 1 - int64(i)
		reads[i] = dex.ReadAttributeMapInstance(Messages, HistoryKey(seq), &msgs[i])
	}
	if _, err := a.Client.GetAttributes(ctx, FlowIDFor(employee), reads...); err != nil {
		return HistoryPage{}, err
	}
	for _, m := range msgs {
		if m.Seq != 0 {
			page.Messages = append(page.Messages, m)
		}
	}
	if lo > 1 {
		page.NextBefore = lo
	}
	return page, nil
}

// ReadAnswer returns the next live answer event after token ("" = oldest retained).
func (a *App) ReadAnswer(ctx context.Context, employee, token string) (AnswerEvent, string, error) {
	var ev AnswerEvent
	m, err := a.Client.ReadStream(ctx, FlowIDFor(employee), Answer, token, &ev)
	if err != nil {
		return ev, token, err
	}
	return ev, m.ResumeToken, nil
}
