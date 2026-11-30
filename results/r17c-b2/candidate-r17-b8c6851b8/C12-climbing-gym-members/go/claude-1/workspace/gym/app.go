package gym

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

const PageSize = 100

var gymIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

var (
	gymFlow     = &GymFlow{}
	shardFlow   = &MemberShardFlow{}
	segmentFlow = &CheckInSegmentFlow{}
)

// Application is the worker plus the client facade for every user action.
type Application struct {
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

func Start(addr, cacheDir string) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 30})
	if err != nil {
		return nil, err
	}
	registry, err := dex.NewRegistry([]dex.Flow{gymFlow, shardFlow, segmentFlow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	a := &Application{cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { a.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, a.Stop(context.Background()))
	}
	return a, nil
}

func (a *Application) Stop(ctx context.Context) error {
	stopErr := a.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-a.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, a.client.Close(), a.cache.Close())
}

func newID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func month(t time.Time) string { return t.UTC().Format("2006-01") }

func checkGymID(id string) error {
	if !gymIDPattern.MatchString(id) {
		return fmt.Errorf("invalid gym id %q", id)
	}
	return nil
}

func (a *Application) start(ctx context.Context, flow dex.Flow, flowID string, input any, reqID string, attrs []dex.InitialAttributeDef) error {
	_, err := a.client.StartFlow(ctx, flow, flowID, input, dex.StartFlowOptions{
		IDReusePolicy: dex.IDReuseAllowIfNotRunning,
		RequestID:     &reqID,
		Attributes:    attrs,
	})
	var already *dex.FlowAlreadyStartedError
	if errors.As(err, &already) {
		return nil // already running
	}
	return err
}

func (a *Application) gymRunning(ctx context.Context, gymID string) (bool, error) {
	info, err := a.client.DescribeFlow(ctx, GymFlowID(gymID))
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return info.Status == dex.FlowRunning, nil
}

// JoinGym opens the gym's directory shards and its gym Flow. Safe to repeat.
func (a *Application) JoinGym(ctx context.Context, gymID string, now time.Time) error {
	if err := checkGymID(gymID); err != nil {
		return err
	}
	if ok, err := a.gymRunning(ctx, gymID); err != nil || ok {
		return err
	}
	joinID := newID()
	for i := 0; i < ShardCount; i++ {
		if err := a.start(ctx, shardFlow, ShardFlowID(gymID, i), nil, joinID, nil); err != nil {
			return err
		}
	}
	joined, err := dex.InitialAttribute(GymJoinedMonth, month(now))
	if err != nil {
		return err
	}
	// The gym Flow starts last: its presence means the gym is fully open.
	return a.start(ctx, gymFlow, GymFlowID(gymID), nil, joinID, []dex.InitialAttributeDef{joined})
}

func (a *Application) joinedMonth(ctx context.Context, gymID string) (string, error) {
	var m string
	res, err := a.client.GetAttributes(ctx, GymFlowID(gymID), dex.ReadAttribute(GymJoinedMonth, &m))
	var nf *dex.FlowNotActiveOrNotFoundError
	var nf2 *dex.FlowNotFoundError
	if errors.As(err, &nf) || errors.As(err, &nf2) {
		return "", fmt.Errorf("unknown gym %q", gymID)
	}
	if err != nil {
		return "", err
	}
	if !res.IsSet(GymJoinedMonth) {
		return "", fmt.Errorf("unknown gym %q", gymID)
	}
	return m, nil
}

func (a *Application) openGym(ctx context.Context, gymID string) error {
	if err := checkGymID(gymID); err != nil {
		return err
	}
	ok, err := a.gymRunning(ctx, gymID)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("gym %q is not open", gymID)
	}
	return nil
}

// LeaveGym closes the gym's Flow, directory shards, and every log segment.
func (a *Application) LeaveGym(ctx context.Context, gymID string, now time.Time) error {
	if err := checkGymID(gymID); err != nil {
		return err
	}
	joined, err := a.joinedMonth(ctx, gymID)
	if err != nil {
		return err
	}
	var ids []string
	for i := 0; i < ShardCount; i++ {
		ids = append(ids, ShardFlowID(gymID, i))
	}
	for _, m := range monthsBetween(joined, month(now)) {
		ids = append(ids, SegmentFlowID(gymID, m))
	}
	ids = append(ids, GymFlowID(gymID)) // last: a failed leave can be repeated
	for _, id := range ids {
		err := a.client.StopFlow(ctx, id, dex.StopOptions{Reason: "gym left the chain"})
		var na *dex.FlowNotActiveOrNotFoundError
		var cl *dex.FlowClosingError
		var nf *dex.FlowNotFoundError
		if err != nil && !errors.As(err, &na) && !errors.As(err, &cl) && !errors.As(err, &nf) {
			return fmt.Errorf("stop %s: %w", id, err)
		}
	}
	return nil
}

func monthsBetween(from, to string) []string {
	f, err1 := time.Parse("2006-01", from)
	t, err2 := time.Parse("2006-01", to)
	if err1 != nil || err2 != nil {
		return nil
	}
	var out []string
	for m := f; !m.After(t); m = m.AddDate(0, 1, 0) {
		out = append(out, m.Format("2006-01"))
	}
	return out
}

func isLockConflict(err error) bool {
	var lc *dex.RPCLockConflictError
	return errors.As(err, &lc)
}

// retry repeats an RPC refused with a lock conflict, with the same request ID,
// using jittered backoff until the caller's context ends.
func retry(ctx context.Context, fn func() error) error {
	delay := 20 * time.Millisecond
	for {
		err := fn()
		if err == nil || !isLockConflict(err) {
			return err
		}
		var j [1]byte
		_, _ = rand.Read(j[:])
		wait := delay/2 + time.Duration(j[0])*delay/512
		select {
		case <-ctx.Done():
			return fmt.Errorf("busy, try again: %w", err)
		case <-time.After(wait):
		}
		if delay < time.Second {
			delay *= 2
		}
	}
}

func (a *Application) memberRPC(ctx context.Context, gymID, card string, call func(flowID, key, reqID string) (MemberResult, error)) error {
	if err := a.openGym(ctx, gymID); err != nil {
		return err
	}
	key, err := InstanceKey(card)
	if err != nil {
		return err
	}
	flowID := ShardFlowID(gymID, ShardOf(card))
	reqID := newID()
	var res MemberResult
	err = retry(ctx, func() error {
		var e error
		res, e = call(flowID, key, reqID)
		return e
	})
	if err != nil {
		return err
	}
	if res.Status != "ok" {
		return fmt.Errorf("member %s: %s", CanonicalCard(card), res.Status)
	}
	return nil
}

func (a *Application) RegisterMember(ctx context.Context, gymID string, m Member) error {
	return a.memberRPC(ctx, gymID, m.Card, func(flowID, key, reqID string) (MemberResult, error) {
		var out MemberResult
		err := a.client.InvokeRPCWithOptions(ctx, flowID, shardFlow.RegisterMember, m, &out, dex.RPCInvokeOptions{
			RequestID:                 &reqID,
			LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, key)},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(key)},
		})
		return out, err
	})
}

// UpdateMember changes the set fields. Concurrent updates of one member serialize
// on its lock; a caller refused after its lock wait is retried here and, if still
// busy, gets the lock-conflict error to try again.
func (a *Application) UpdateMember(ctx context.Context, gymID string, u MemberUpdate) error {
	return a.memberRPC(ctx, gymID, u.Card, func(flowID, key, reqID string) (MemberResult, error) {
		var out MemberResult
		err := a.client.InvokeRPCWithOptions(ctx, flowID, shardFlow.UpdateMember, u, &out, dex.RPCInvokeOptions{
			RequestID:                 &reqID,
			LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, key)},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(key)},
		})
		return out, err
	})
}

// GetMember reads exactly one member record, without a Worker. found=false when absent.
func (a *Application) GetMember(ctx context.Context, gymID, card string) (Member, bool, error) {
	var m Member
	if err := checkGymID(gymID); err != nil {
		return m, false, err
	}
	key, err := InstanceKey(card)
	if err != nil {
		return m, false, err
	}
	res, err := a.client.GetAttributes(ctx, ShardFlowID(gymID, ShardOf(card)), dex.ReadAttributeMapInstance(Members, key, &m))
	if err != nil {
		return m, false, err
	}
	return m, res.IsMapInstanceSet(Members, key), nil
}

// RecordCheckIn appends a check-in to the gym's log.
func (a *Application) RecordCheckIn(ctx context.Context, gymID, card string, at time.Time) error {
	if err := a.openGym(ctx, gymID); err != nil {
		return err
	}
	if CanonicalCard(card) == "" {
		return errors.New("empty card number")
	}
	at = at.UTC()
	segID := SegmentFlowID(gymID, month(at))
	req := CheckInRequest{Card: card, At: at.Format(time.RFC3339Nano)}
	reqID := newID()
	invoke := func() error {
		return a.client.InvokeRPCWithOptions(ctx, segID, segmentFlow.AppendCheckIn, req, nil, dex.RPCInvokeOptions{RequestID: &reqID})
	}
	err := retry(ctx, invoke)
	var na *dex.FlowNotActiveOrNotFoundError
	if errors.As(err, &na) {
		if err := a.start(ctx, segmentFlow, segID, nil, "open-"+segID, nil); err != nil {
			return err
		}
		err = retry(ctx, invoke)
	}
	return err
}

// Cursor marks the position after which older entries follow. Zero value = newest.
type Cursor struct {
	Month string `json:"month"`
	Seq   int64  `json:"seq"` // entries with sequence < Seq in Month; -1 = whole month
}

type Page struct {
	Entries []CheckIn `json:"entries"`
	Next    *Cursor   `json:"next,omitempty"`
}

// ListCheckIns returns up to 100 entries newest first, starting at cursor (nil = newest).
// A page for a given cursor never changes, because the log is append-only and the
// cursor is a sequence position rather than an offset from the newest entry.
func (a *Application) ListCheckIns(ctx context.Context, gymID string, cur *Cursor, now time.Time) (Page, error) {
	var page Page
	joined, err := a.joinedMonth(ctx, gymID)
	if err != nil {
		return page, err
	}
	m, seq := month(now), int64(-1)
	if cur != nil {
		m, seq = cur.Month, cur.Seq
	}
	for len(page.Entries) < PageSize && m >= joined {
		var count int64
		segID := SegmentFlowID(gymID, m)
		res, err := a.client.GetAttributes(ctx, segID, dex.ReadAttribute(LogCount, &count))
		var na *dex.FlowNotActiveOrNotFoundError
		var nf *dex.FlowNotFoundError
		if err != nil && !errors.As(err, &na) && !errors.As(err, &nf) {
			return page, err
		}
		if err != nil || !res.IsSet(LogCount) {
			count = 0
		}
		upper := count
		if seq >= 0 && seq < count {
			upper = seq
		}
		lo := upper - int64(PageSize-len(page.Entries))
		if lo < 0 {
			lo = 0
		}
		if upper > lo {
			entries := make([]CheckIn, upper-lo)
			reads := make([]dex.AttributeRead, 0, len(entries))
			for s := lo; s < upper; s++ {
				reads = append(reads, dex.ReadAttributeMapInstance(LogEntries, EntryKey(s), &entries[s-lo]))
			}
			if _, err := a.client.GetAttributes(ctx, segID, reads...); err != nil {
				return page, err
			}
			for i := len(entries) - 1; i >= 0; i-- {
				page.Entries = append(page.Entries, entries[i])
			}
		}
		if lo > 0 {
			page.Next = &Cursor{Month: m, Seq: lo}
			return page, nil
		}
		t, _ := time.Parse("2006-01", m)
		m, seq = t.AddDate(0, -1, 0).Format("2006-01"), -1
		page.Next = nil
		if m >= joined {
			page.Next = &Cursor{Month: m, Seq: -1}
		}
	}
	return page, nil
}
