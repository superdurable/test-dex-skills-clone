package app

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

// Application wires the Registry, Client and (optionally) the Worker.
type Application struct {
	flow         *TravelConversationFlow
	cache        *blobcache.Cache
	client       *dex.Client
	worker       *dex.Worker
	workerResult chan error
}

type Options struct {
	DexAddress string
	CacheDir   string
	Config     Config
	RunWorker  bool
}

func New(opts Options) (*Application, error) {
	svc, err := NewServicesFromEnv()
	if err != nil {
		return nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: opts.CacheDir, MaxBytes: 256 << 20})
	if err != nil {
		return nil, err
	}
	a := &Application{cache: cache, workerResult: make(chan error, 1)}
	a.flow = NewTravelConversationFlow(svc, func() *dex.Client { return a.client }, opts.Config)
	registry, err := dex.NewRegistry([]dex.Flow{a.flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	a.client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: opts.DexAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	if opts.RunWorker {
		a.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
			FlowServiceAddress: opts.DexAddress,
			Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32, ReservedRPCTasks: ptr.Any(8)},
		})
		if err != nil {
			return nil, errors.Join(err, a.client.Close(), cache.Close())
		}
		go func() { a.workerResult <- a.worker.Start() }()
		wctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := a.worker.WaitPullRegistered(wctx); err != nil {
			return nil, errors.Join(err, a.Stop(context.Background()))
		}
	}
	return a, nil
}

// WorkerDone reports the end of Worker.Start.
func (a *Application) WorkerDone() <-chan error { return a.workerResult }

func (a *Application) Stop(ctx context.Context) error {
	var errs []error
	if a.worker != nil {
		errs = append(errs, a.worker.Stop(ctx))
		select {
		case e := <-a.workerResult:
			errs = append(errs, e)
		case <-ctx.Done():
		}
	}
	errs = append(errs, a.client.Close(), a.cache.Close())
	return errors.Join(errs...)
}

// ---------------------------------------------------------------- user actions

// Start creates the employee's conversation. Safe to repeat: the request ID is fixed per
// employee, so repeats return the existing run; there is only ever one conversation.
func (a *Application) Start(ctx context.Context, employee string) (string, error) {
	if employee == "" {
		return "", errors.New("employee is required")
	}
	var attrs []dex.InitialAttributeDef
	for _, mk := range []func() (dex.InitialAttributeDef, error){
		func() (dex.InitialAttributeDef, error) {
			return dex.InitialAttribute(MetaAttr, ConversationMeta{NextSeq: 1})
		},
		func() (dex.InitialAttributeDef, error) {
			return dex.InitialAttribute(TurnStateAttr, TurnState{Status: "idle"})
		},
		func() (dex.InitialAttributeDef, error) { return dex.InitialAttribute(ModelChoiceAttr, ModelFast) },
	} {
		at, err := mk()
		if err != nil {
			return "", err
		}
		attrs = append(attrs, at)
	}
	reqID := "start-" + FlowID(employee)
	return a.client.StartFlow(ctx, a.flow, FlowID(employee), nil, dex.StartFlowOptions{
		RequestID:      &reqID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
		Attributes:     attrs,
	})
}

// invoke retries an RPC that lost a lock race (RPCs never wait for locks) with the same request ID.
func (a *Application) invoke(ctx context.Context, employee string, rpc any, in, out any, requestID string) error {
	delay := 20 * time.Millisecond
	for {
		err := a.client.InvokeRPCWithOptions(ctx, FlowID(employee), rpc, in, out, dex.RPCInvokeOptions{RequestID: &requestID})
		var lock *dex.RPCLockConflictError
		if !errors.As(err, &lock) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(delay + time.Duration(rand.Int63n(int64(delay)))):
		}
		if delay < time.Second {
			delay *= 2
		}
	}
}

func newID(prefix string) string { return fmt.Sprintf("%s-%d-%06d", prefix, time.Now().UnixNano(), rand.Intn(1000000)) }

// Send queues a message. id makes a retried send count once; empty generates one.
func (a *Application) Send(ctx context.Context, employee, id, text string) (SendOutput, error) {
	if id == "" {
		id = newID("msg")
	}
	var out SendOutput
	err := a.invoke(ctx, employee, a.flow.SendMessage, SendInput{ID: id, Text: text}, &out, "send-"+id)
	return out, err
}

// Stop ends the current answer. An answer's streamed text is replaced by the saved state.
func (a *Application) StopAnswer(ctx context.Context, employee string) (StopOutput, error) {
	var out StopOutput
	err := a.invoke(ctx, employee, a.flow.StopAnswer, nil, &out, newID("stop"))
	return out, err
}

// Decide approves or rejects the pending request requestID.
func (a *Application) Decide(ctx context.Context, employee, requestID string, approve bool, hash string) (DecideOutput, error) {
	var out DecideOutput
	// One logical decision per request: a repeated call replays the first answer.
	err := a.invoke(ctx, employee, a.flow.DecideApproval, DecideInput{RequestID: requestID, Approve: approve, Hash: hash}, &out, "decide-"+requestID+fmt.Sprint("-", approve))
	return out, err
}

func (a *Application) SetModel(ctx context.Context, employee, model string) (SetModelInput, error) {
	var out SetModelInput
	err := a.invoke(ctx, employee, a.flow.SetModel, SetModelInput{Model: model}, &out, newID("model"))
	return out, err
}

// ---------------------------------------------------------------- reads

func (a *Application) Snapshot(ctx context.Context, employee string) (Snapshot, error) {
	var out Snapshot
	err := a.client.InvokeRPC(ctx, FlowID(employee), a.flow.GetSnapshot, nil, &out)
	return out, err
}

type HistoryPage struct {
	Messages []Message `json:"messages"`
	// Older is the cursor for the previous page (pass as before); 0 when there is none.
	Older int64 `json:"older"`
	// Newer is the cursor for the next page (pass as after); 0 when there is none.
	Newer int64 `json:"newer"`
	Total int64 `json:"total"`
}

// History reads the saved history, never the model context. before>0 pages backwards from
// that sequence number; after>0 pages forwards; neither returns the newest page.
func (a *Application) History(ctx context.Context, employee string, after, before int64, limit int) (HistoryPage, error) {
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var meta ConversationMeta
	if _, err := a.client.GetAttributes(ctx, FlowID(employee), dex.ReadAttribute(MetaAttr, &meta)); err != nil {
		return HistoryPage{}, err
	}
	last := meta.NextSeq - 1
	page := HistoryPage{Total: last, Messages: []Message{}}
	var lo, hi int64
	switch {
	case after > 0:
		lo, hi = after+1, min(last, after+int64(limit))
	case before > 0:
		hi = min(before-1, last)
		lo = max(1, hi-int64(limit)+1)
	default:
		hi, lo = last, max(1, last-int64(limit)+1)
	}
	if hi < lo {
		return page, nil
	}
	msgs, err := readMessages(ctx, a.client, FlowID(employee), lo, hi)
	if err != nil {
		return page, err
	}
	page.Messages = msgs
	if lo > 1 {
		page.Older = lo
	}
	if hi < last {
		page.Newer = hi
	}
	return page, nil
}

// ReadAnswer returns the next live answer delta after token (empty token: oldest retained).
func (a *Application) ReadAnswer(ctx context.Context, employee, token string) (AnswerDelta, string, error) {
	var d AnswerDelta
	m, err := a.client.ReadStream(ctx, FlowID(employee), Answer, token, &d)
	if err != nil {
		return d, token, err
	}
	return d, m.ResumeToken, nil
}

func (a *Application) Describe(ctx context.Context, employee string) (dex.FlowInfo, error) {
	return a.client.DescribeFlow(ctx, FlowID(employee))
}
