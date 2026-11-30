package gym

import (
	"context"
	"errors"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// App is the process: one Registry, one Worker, one Client. Its methods are the
// user actions.
type App struct {
	cache  *blobcache.Cache
	worker *dex.Worker
	client *dex.Client
	result chan error
	gym    *GymFlow
	dir    *MemberDirectoryFlow
}

func Start(addr, cacheDir string) (*App, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	app := &App{cache: cache, result: make(chan error, 1)}
	dir, seg := &MemberDirectoryFlow{}, &LogSegmentFlow{}
	app.dir = dir
	app.gym = NewGymFlow(func() *dex.Client { return app.client }, dir, seg)
	registry, err := dex.NewRegistry([]dex.Flow{app.gym, dir, seg})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.client, err = dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: addr})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	app.worker, err = dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: addr,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	})
	if err != nil {
		return nil, errors.Join(err, app.client.Close(), cache.Close())
	}
	go func() { app.result <- app.worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := app.worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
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

func isGone(err error) bool {
	var nf *dex.FlowNotFoundError
	var na *dex.FlowNotActiveOrNotFoundError
	var cl *dex.FlowClosingError
	return errors.As(err, &nf) || errors.As(err, &na) || errors.As(err, &cl)
}

// ------------------------------------------------------------------ gyms

// OpenGym is called when a gym joins the chain. It is idempotent per gym id.
func (a *App) OpenGym(ctx context.Context, gymID string) error {
	id, err := NormalizeGymID(gymID)
	if err != nil {
		return err
	}
	rid := "open-" + id
	_, err = a.client.StartFlow(ctx, a.gym, GymFlowID(id), GymSpec{GymID: id}, dex.StartFlowOptions{
		RequestID:      &rid,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
	var as *dex.FlowAlreadyStartedError
	if errors.As(err, &as) {
		return ErrGymAlreadyExist
	}
	if err != nil {
		return err
	}
	var status string
	return a.client.WaitForAttributeMatch(ctx, GymFlowID(id), GymStatus,
		dex.AttributeMatchEqual("open"), &status, dex.WaitForAttributeOptions{})
}

// CloseGym is called when a gym leaves the chain. It returns once the gym and
// all its shards and log segments are closed.
func (a *App) CloseGym(ctx context.Context, gymID string) error {
	id, err := NormalizeGymID(gymID)
	if err != nil {
		return err
	}
	if err := a.requireOpen(ctx, id); err != nil {
		return err
	}
	if err := a.client.InvokeRPC(ctx, GymFlowID(id), a.gym.RequestClose, nil, nil); err != nil && !isGone(err) {
		return err
	}
	res, err := a.client.WaitForFlow(ctx, GymFlowID(id), dex.WaitForFlowOptions{})
	for {
		var lp *dex.LongPollTimeoutError
		if errors.As(err, &lp) && ctx.Err() == nil {
			res, err = a.client.WaitForFlow(ctx, GymFlowID(id), dex.WaitForFlowOptions{})
			continue
		}
		break
	}
	if err != nil {
		return err
	}
	if res.Status != dex.FlowCompleted {
		return errors.New("gym close ended as " + string(res.Status) + ": " + res.ErrorMessage)
	}
	return nil
}

func (a *App) requireOpen(ctx context.Context, gymID string) error {
	var status string
	_, err := a.client.GetAttributes(ctx, GymFlowID(gymID), dex.ReadAttribute(GymStatus, &status))
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return ErrGymNotFound
	}
	if err != nil {
		return err
	}
	if status != "open" {
		return ErrGymClosed
	}
	return nil
}

func (a *App) target(ctx context.Context, gymID, card string, check bool) (gid, c, flowID string, err error) {
	if gid, err = NormalizeGymID(gymID); err != nil {
		return
	}
	if c, err = NormalizeCard(card); err != nil {
		return
	}
	if check {
		if err = a.requireOpen(ctx, gid); err != nil {
			return
		}
	}
	flowID = ShardFlowID(gid, shardIndex(c))
	return
}

// ------------------------------------------------------------------ members

func (a *App) RegisterMember(ctx context.Context, gymID string, m Member) (Member, error) {
	_, card, fid, err := a.target(ctx, gymID, m.Card, true)
	if err != nil {
		return Member{}, err
	}
	m.Card = card
	return a.memberRPC(ctx, card, func(o dex.RPCInvokeOptions, out *MemberReply) error {
		return a.client.InvokeRPCWithOptions(ctx, fid, a.dir.RegisterMember, m, out, o)
	})
}

// UpdateMember changes the non-nil fields. ErrBusy means another desk is
// updating the same member right now and the caller should try again.
func (a *App) UpdateMember(ctx context.Context, gymID, card string, p MemberPatch) (Member, error) {
	_, c, fid, err := a.target(ctx, gymID, card, true)
	if err != nil {
		return Member{}, err
	}
	return a.memberRPC(ctx, c, func(o dex.RPCInvokeOptions, out *MemberReply) error {
		return a.client.InvokeRPCWithOptions(ctx, fid, a.dir.UpdateMember, UpdateRequest{Card: c, Patch: p}, out, o)
	})
}

func (a *App) memberRPC(ctx context.Context, card string, call func(dex.RPCInvokeOptions, *MemberReply) error) (Member, error) {
	opts := dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, card)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(card)},
	}
	var out MemberReply
	var err error
	// A lock conflict means another desk holds this member; retry briefly, then report busy.
	for attempt := 0; attempt < 6; attempt++ {
		out = MemberReply{}
		err = call(opts, &out)
		var lc *dex.RPCLockConflictError
		if !errors.As(err, &lc) {
			break
		}
		select {
		case <-time.After(time.Duration(20<<attempt) * time.Millisecond):
		case <-ctx.Done():
			return Member{}, ctx.Err()
		}
	}
	var lc *dex.RPCLockConflictError
	switch {
	case errors.As(err, &lc):
		return Member{}, ErrBusy
	case isGone(err):
		return Member{}, ErrGymClosed
	case err != nil:
		return Member{}, err
	}
	switch out.Status {
	case "exists":
		return out.Member, ErrMemberExists
	case "notfound":
		return Member{}, ErrMemberNotFound
	}
	return out.Member, nil
}

// GetMember reads one member instance without a Worker and without loading the directory.
func (a *App) GetMember(ctx context.Context, gymID, card string) (Member, error) {
	_, c, fid, err := a.target(ctx, gymID, card, true)
	if err != nil {
		return Member{}, err
	}
	var m Member
	res, err := a.client.GetAttributes(ctx, fid, dex.ReadAttributeMapInstance(Members, c, &m))
	if err != nil {
		if isGone(err) {
			return Member{}, ErrGymClosed
		}
		return Member{}, err
	}
	if !res.IsMapInstanceSet(Members, c) {
		return Member{}, ErrMemberNotFound
	}
	return m, nil
}

// ------------------------------------------------------------------ check-ins

// CheckIn adds an entry to the gym's log. It confirms the entry is stored; the
// log Step assigns its position. ErrBusyLog means the queue is full: retry.
func (a *App) CheckIn(ctx context.Context, gymID, card string, at time.Time) error {
	gid, c, _, err := a.target(ctx, gymID, card, false)
	if err != nil {
		return err
	}
	if at.IsZero() {
		at = time.Now().UTC()
	}
	err = a.client.InvokeRPC(ctx, GymFlowID(gid), a.gym.RecordCheckIn, CheckIn{Card: c, At: at.UTC()}, nil)
	var nf *dex.FlowNotFoundError
	switch {
	case errors.As(err, &nf):
		return ErrGymNotFound
	case isGone(err):
		return ErrGymClosed
	case err != nil && dexResourceExhausted(err):
		return ErrBusyLog
	}
	return err
}

// LogSize returns the number of check-ins already in the log.
func (a *App) LogSize(ctx context.Context, gymID string) (int64, error) {
	gid, err := NormalizeGymID(gymID)
	if err != nil {
		return 0, err
	}
	st, err := a.readState(ctx, gid)
	return st.NextSeq, err
}

func (a *App) readState(ctx context.Context, gid string) (LogState, error) {
	var st LogState
	var status string
	_, err := a.client.GetAttributes(ctx, GymFlowID(gid),
		dex.ReadAttribute(LogHeadState, &st), dex.ReadAttribute(GymStatus, &status))
	var nf *dex.FlowNotFoundError
	if errors.As(err, &nf) {
		return st, ErrGymNotFound
	}
	if err == nil && status != "open" {
		err = ErrGymClosed
	}
	return st, err
}

// CheckInPage returns up to 100 entries, newest first. before == 0 starts at the
// newest entry; otherwise pass the Next of the previous page. A page addressed by
// its Cursor never changes, so reading it again returns the same entries.
func (a *App) CheckInPage(ctx context.Context, gymID string, before int64) (Page, error) {
	gid, err := NormalizeGymID(gymID)
	if err != nil {
		return Page{}, err
	}
	for attempt := 0; attempt < 8; attempt++ {
		st1, err := a.readState(ctx, gid)
		if err != nil {
			return Page{}, err
		}
		cur := before
		if cur == 0 {
			cur = st1.NextSeq
		}
		if cur < 0 || cur > st1.NextSeq {
			return Page{}, ErrInvalidCursor
		}
		lo := cur - PageSize
		if lo < 0 {
			lo = 0
		}
		page := Page{Cursor: cur, Next: lo, HasMore: lo > 0}
		if cur == 0 {
			return page, nil
		}
		found := map[int64]CheckIn{}
		firstGymChunk := int64(st1.SegmentsArchived * chunksPerSeg)
		// Archived part: immutable segments.
		var gymReads []dex.AttributeRead
		gymChunks := make([][]CheckIn, 0)
		var gymKeys []string
		for c := lo / chunkSize; c <= (cur-1)/chunkSize; c++ {
			if c < firstGymChunk {
				var chunk []CheckIn
				_, err := a.client.GetAttributes(ctx, SegmentFlowID(gid, int(c/chunksPerSeg)),
					dex.ReadAttributeMapInstance(LogChunks, chunkKey(c), &chunk))
				if err != nil {
					return Page{}, err
				}
				for _, e := range chunk {
					found[e.Seq] = e
				}
			} else {
				gymKeys = append(gymKeys, chunkKey(c))
			}
		}
		if len(gymKeys) > 0 {
			gymKeys = append(gymKeys, "open")
			gymChunks = make([][]CheckIn, len(gymKeys))
			for i, k := range gymKeys {
				gymReads = append(gymReads, dex.ReadAttributeMapInstance(LogChunks, k, &gymChunks[i]))
			}
			var st2 LogState
			gymReads = append(gymReads, dex.ReadAttribute(LogHeadState, &st2))
			if _, err := a.client.GetAttributes(ctx, GymFlowID(gid), gymReads...); err != nil {
				return Page{}, err
			}
			if st2.SegmentsArchived != st1.SegmentsArchived {
				continue // a segment was archived meanwhile; re-plan
			}
			for _, ch := range gymChunks {
				for _, e := range ch {
					found[e.Seq] = e
				}
			}
		}
		complete := true
		for s := cur - 1; s >= lo; s-- {
			e, ok := found[s]
			if !ok {
				complete = false
				break
			}
			page.Entries = append(page.Entries, e)
		}
		if complete {
			return page, nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	return Page{}, errors.New("check-in page not readable consistently; try again")
}
