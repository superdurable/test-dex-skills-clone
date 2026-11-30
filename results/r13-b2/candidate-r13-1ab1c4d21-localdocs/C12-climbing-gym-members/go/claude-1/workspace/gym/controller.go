package gym

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

var ErrGymClosed = errors.New("gym is not open")

// Controller starts the application and triggers every user action.
type Controller struct {
	flow         *GymFlow
	cache        *blobcache.Cache
	client       *dex.Client
	worker       *dex.Worker
	workerResult chan error
}

// NewClientOnly builds a controller that only calls Dex (no Worker).
func NewController(addr, cacheDir string, runWorker bool) (*Controller, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewGymFlow()
	reg, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(reg, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	c := &Controller{flow: flow, cache: cache, client: client}
	if runWorker {
		w, err := dex.NewWorker(reg, cache, dex.WorkerOptions{
			FlowServiceAddress: addr,
			Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
		})
		if err != nil {
			return nil, errors.Join(err, client.Close(), cache.Close())
		}
		c.worker = w
		c.workerResult = make(chan error, 1)
		go func() { c.workerResult <- w.Start() }()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := w.WaitPullRegistered(ctx); err != nil {
			return nil, errors.Join(err, c.Close(context.Background()))
		}
	}
	return c, nil
}

func (c *Controller) Close(ctx context.Context) error {
	var errs []error
	if c.worker != nil {
		errs = append(errs, c.worker.Stop(ctx))
		select {
		case e := <-c.workerResult:
			errs = append(errs, e)
		case <-ctx.Done():
		}
	}
	errs = append(errs, c.client.Close(), c.cache.Close())
	return errors.Join(errs...)
}

// GymFlowID is the Flow ID of a gym.
func GymFlowID(gymID string) (string, error) {
	g := strings.ToLower(strings.Join(strings.Fields(gymID), ""))
	if g == "" {
		return "", errors.New("empty gym id")
	}
	return "gym-" + g, nil
}

// JoinGym opens the directory and log of a gym. Repeating it is safe.
// A gym ID that has left the chain cannot be reused (assumption).
func (c *Controller) JoinGym(ctx context.Context, gymID string) error {
	id, err := GymFlowID(gymID)
	if err != nil {
		return err
	}
	req := "join-" + id
	_, err = c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{
		RequestID:      &req,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	return err
}

// LeaveGym closes the gym's directory and log as a whole.
func (c *Controller) LeaveGym(ctx context.Context, gymID string) error {
	id, err := GymFlowID(gymID)
	if err != nil {
		return err
	}
	err = c.client.StopFlow(ctx, id, dex.StopOptions{Type: dex.CancelFlow})
	var na *dex.FlowNotActiveOrNotFoundError
	var cl *dex.FlowClosingError
	if errors.As(err, &na) || errors.As(err, &cl) {
		return nil
	}
	return err
}

// openFlowID checks the gym is open (reads would otherwise succeed on a closed run).
func (c *Controller) openFlowID(ctx context.Context, gymID string) (string, error) {
	id, err := GymFlowID(gymID)
	if err != nil {
		return "", err
	}
	info, err := c.client.DescribeFlow(ctx, id)
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return "", ErrGymClosed
	}
	if err != nil {
		return "", err
	}
	if info.Status != dex.FlowRunning {
		return "", ErrGymClosed
	}
	return id, nil
}

// withRetry retries a lock conflict with jittered backoff; all attempts share one request ID.
func withRetry(ctx context.Context, call func() error) error {
	delay := 10 * time.Millisecond
	for attempt := 0; ; attempt++ {
		err := call()
		var lc *dex.RPCLockConflictError
		if !errors.As(err, &lc) || attempt >= 12 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay + time.Duration(rand.Int63n(int64(delay)))):
		}
		if delay < time.Second {
			delay *= 2
		}
	}
}

func reqID(prefix string) *string {
	s := fmt.Sprintf("%s-%d-%d", prefix, time.Now().UnixNano(), rand.Int63())
	return &s
}

func (c *Controller) memberCall(ctx context.Context, gymID, card string, rpc any, in any, write bool) (MemberResult, error) {
	var out MemberResult
	id, err := c.openFlowID(ctx, gymID)
	if err != nil {
		return out, err
	}
	canon, err := CanonicalCard(card)
	if err != nil {
		return out, err
	}
	inst := MemberInstance(canon)
	opts := dex.RPCInvokeOptions{
		LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(inst)},
		RequestID:                 reqID("member"),
	}
	if write {
		opts.LockAttributeMapInstances = []dex.AttributeLock{dex.LockAttributeMap(Members, inst)}
	}
	err = withRetry(ctx, func() error {
		switch r := rpc.(type) {
		case func(dex.Context, Member) (*dex.RPCResult[MemberResult], error):
			return c.client.InvokeRPCWithOptions(ctx, id, r, in.(Member), &out, opts)
		case func(dex.Context, MemberPatch) (*dex.RPCResult[MemberResult], error):
			return c.client.InvokeRPCWithOptions(ctx, id, r, in.(MemberPatch), &out, opts)
		default:
			return c.client.InvokeRPCWithOptions(ctx, id, rpc.(func(dex.Context, string) (*dex.RPCResult[MemberResult], error)), in.(string), &out, opts)
		}
	})
	return out, err
}

func (c *Controller) RegisterMember(ctx context.Context, gymID string, m Member) (MemberResult, error) {
	return c.memberCall(ctx, gymID, m.CardNumber, c.flow.RegisterMember, m, true)
}

func (c *Controller) UpdateMember(ctx context.Context, gymID string, p MemberPatch) (MemberResult, error) {
	return c.memberCall(ctx, gymID, p.CardNumber, c.flow.UpdateMember, p, true)
}

func (c *Controller) GetMember(ctx context.Context, gymID, card string) (MemberResult, error) {
	return c.memberCall(ctx, gymID, card, c.flow.GetMember, card, false)
}

// CheckIn adds an entry to the gym's log. at zero means now.
func (c *Controller) CheckIn(ctx context.Context, gymID, card string, at time.Time) (CheckIn, error) {
	var out CheckIn
	id, err := c.openFlowID(ctx, gymID)
	if err != nil {
		return out, err
	}
	if at.IsZero() {
		at = time.Now()
	}
	opts := dex.RPCInvokeOptions{RequestID: reqID("checkin")}
	err = withRetry(ctx, func() error {
		return c.client.InvokeRPCWithOptions(ctx, id, c.flow.RecordCheckIn,
			CheckInRequest{CardNumber: card, At: at}, &out, opts)
	})
	return out, err
}

// CheckInPage reads one page, newest first. before=0 starts at the newest entry;
// pass Page.NextBefore to read older pages. A page read with a given nonzero
// cursor never changes; the Before of a first page can be reused to re-read it.
func (c *Controller) CheckInPage(ctx context.Context, gymID string, before int64) (Page, error) {
	var out Page
	id, err := c.openFlowID(ctx, gymID)
	if err != nil {
		return out, err
	}
	if before <= 0 {
		var next int64
		if _, err := c.client.GetAttributes(ctx, id, dex.ReadAttribute(NextCheckInSeq, &next)); err != nil {
			return out, err
		}
		before = next
	}
	err = c.client.InvokeRPCWithOptions(ctx, id, c.flow.GetCheckInPage, PageRequest{Before: before}, &out,
		dex.RPCInvokeOptions{LoadAttributeMapInstances: ChunkLoads(before)})
	return out, err
}
