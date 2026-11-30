package gym

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ErrTryAgain reports that another desk is updating the same member right now.
var ErrTryAgain = errors.New("member is being updated by another desk, try again")

// ErrGymNotOpen reports a call for a gym that is not open.
var ErrGymNotOpen = errors.New("gym is not open")

// Application is the Worker and Client of the gym process.
type Application struct {
	flow         *GymFlow
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	workerResult chan error
}

// StartApplication starts the Worker and the Client against a Dex Server.
func StartApplication(flowServiceAddress, cacheDir string) (*Application, error) {
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 1 << 28})
	if err != nil {
		return nil, err
	}
	flow := NewGymFlow()
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: flowServiceAddress})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{
		FlowServiceAddress: flowServiceAddress,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 16},
	})
	if err != nil {
		return nil, errors.Join(err, client.Close(), cache.Close())
	}
	app := &Application{flow: flow, cache: cache, worker: worker, client: client, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(ctx); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// Stop drains the Worker, then closes the Client and the cache.
func (app *Application) Stop(ctx context.Context) error {
	stopErr := app.worker.Stop(ctx)
	var runErr error
	select {
	case runErr = <-app.workerResult:
	case <-ctx.Done():
		runErr = ctx.Err()
	}
	return errors.Join(stopErr, runErr, app.client.Close(), app.cache.Close())
}

// FlowID is the Flow of one gym.
func FlowID(gymID string) (string, error) {
	id := strings.TrimSpace(gymID)
	if id == "" {
		return "", errors.New("gym id is empty")
	}
	return "gym-" + id, nil
}

func mapOpenError(err error) error {
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	var closing *dex.FlowClosingError
	if errors.As(err, &notActive) || errors.As(err, &notFound) || errors.As(err, &closing) {
		return ErrGymNotOpen
	}
	return err
}

// OpenGym starts the gym's directory and log. Opening an open gym is a no-op.
func (app *Application) OpenGym(ctx context.Context, gymID string) error {
	flowID, err := FlowID(gymID)
	if err != nil {
		return err
	}
	requestID := "open-" + flowID
	_, err = app.client.StartFlow(ctx, app.flow, flowID, int64(0), dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

// CloseGym closes the gym's directory and log as a whole.
func (app *Application) CloseGym(ctx context.Context, gymID string) error {
	flowID, err := FlowID(gymID)
	if err != nil {
		return err
	}
	err = app.client.StopFlow(ctx, flowID, dex.StopOptions{Type: dex.TerminateFlow, Reason: "gym left the chain"})
	return mapOpenError(err)
}

// RegisterMember adds a member; the result says if the card already exists.
func (app *Application) RegisterMember(ctx context.Context, gymID string, request RegisterMemberRequest) (MemberResult, error) {
	flowID, options, err := app.memberTarget(gymID, request.Card)
	if err != nil {
		return MemberResult{Outcome: OutcomeInvalid, Reason: err.Error()}, nil
	}
	var result MemberResult
	err = app.client.InvokeRPCWithOptions(ctx, flowID, app.flow.RegisterMember, request, &result, options)
	return result, mapRPCError(err)
}

// UpdateMember changes some fields of a member. ErrTryAgain means another
// desk holds the same member; nothing was changed.
func (app *Application) UpdateMember(ctx context.Context, gymID string, request UpdateMemberRequest) (MemberResult, error) {
	flowID, options, err := app.memberTarget(gymID, request.Card)
	if err != nil {
		return MemberResult{Outcome: OutcomeInvalid, Reason: err.Error()}, nil
	}
	var result MemberResult
	err = app.client.InvokeRPCWithOptions(ctx, flowID, app.flow.UpdateMember, request, &result, options)
	return result, mapRPCError(err)
}

// GetMember reads one member without loading the directory.
func (app *Application) GetMember(ctx context.Context, gymID, card string) (MemberResult, error) {
	flowID, err := FlowID(gymID)
	if err != nil {
		return MemberResult{}, err
	}
	key, err := MemberKey(card)
	if err != nil {
		return MemberResult{Outcome: OutcomeInvalid, Reason: err.Error()}, nil
	}
	var member Member
	read, err := app.client.GetAttributes(ctx, flowID, dex.ReadAttributeMapInstance(Members, key, &member))
	if err != nil {
		return MemberResult{}, mapOpenError(err)
	}
	if !read.IsMapInstanceSet(Members, key) {
		return MemberResult{Outcome: OutcomeNotFound}, nil
	}
	return MemberResult{Outcome: OutcomeOK, Member: member}, nil
}

// RecordCheckIn queues a check-in at the given time (RFC 3339 text supplied by
// the caller). It appears in the log once the log writer has taken it.
func (app *Application) RecordCheckIn(ctx context.Context, gymID, card, at string) error {
	flowID, err := FlowID(gymID)
	if err != nil {
		return err
	}
	return mapOpenError(app.client.InvokeRPC(ctx, flowID, app.flow.RecordCheckIn, CheckInEvent{Card: card, At: at}, nil))
}

// CheckInPage is one page of the log, newest first.
type CheckInPage struct {
	Entries []CheckInEntry
	// Before is the cursor of the next older page; nil on the oldest page.
	Before *int64
}

// ListCheckIns returns up to 100 entries with sequence below before, newest
// first. A nil before starts at the newest entry. The same non-nil cursor
// always returns the same entries: entries never change once logged.
func (app *Application) ListCheckIns(ctx context.Context, gymID string, before *int64) (CheckInPage, error) {
	flowID, err := FlowID(gymID)
	if err != nil {
		return CheckInPage{}, err
	}
	upper := int64(0)
	if before != nil {
		upper = *before
	} else if _, err := app.client.GetAttributes(ctx, flowID, dex.ReadAttribute(NextCheckInSequence, &upper)); err != nil {
		return CheckInPage{}, mapOpenError(err)
	}
	if upper <= 0 {
		return CheckInPage{}, nil
	}
	lower := max(upper-LogPageSize, 0)
	// The page spans at most two chunks. A chunk is read as its archive
	// token, and as "current" in case it is not archived yet.
	chunks := map[int64]*[2]LogChunk{}
	var reads []dex.AttributeRead
	var starts []int64
	for _, sequence := range []int64{lower, upper - 1} {
		start := sequence / LogPageSize * LogPageSize
		if chunks[start] != nil {
			continue
		}
		chunks[start] = &[2]LogChunk{}
		starts = append(starts, start)
		reads = append(reads, dex.ReadAttributeMapInstance(CheckInChunks, ChunkToken(start), &chunks[start][0]))
	}
	var current LogChunk
	reads = append(reads, dex.ReadAttributeMapInstance(CheckInChunks, currentChunk, &current))
	if _, err := app.client.GetAttributes(ctx, flowID, reads...); err != nil {
		return CheckInPage{}, mapOpenError(err)
	}
	var entries []CheckInEntry
	for _, start := range starts {
		source := chunks[start][0].Entries
		if len(source) == 0 { // not archived: the chunk is still current
			source = current.Entries
		}
		for _, entry := range source {
			if entry.Sequence >= lower && entry.Sequence < upper {
				entries = append(entries, entry)
			}
		}
	}
	// Newest first.
	sortNewestFirst(entries)
	page := CheckInPage{Entries: entries}
	if lower > 0 {
		page.Before = &lower
	}
	return page, nil
}

func sortNewestFirst(entries []CheckInEntry) {
	for i := 1; i < len(entries); i++ {
		for j := i; j > 0 && entries[j].Sequence > entries[j-1].Sequence; j-- {
			entries[j], entries[j-1] = entries[j-1], entries[j]
		}
	}
}

func (app *Application) memberTarget(gymID, card string) (string, dex.RPCInvokeOptions, error) {
	flowID, err := FlowID(gymID)
	if err != nil {
		return "", dex.RPCInvokeOptions{}, err
	}
	key, err := MemberKey(card)
	if err != nil {
		return "", dex.RPCInvokeOptions{}, err
	}
	return flowID, dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, key)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(key)},
	}, nil
}

func mapRPCError(err error) error {
	var conflict *dex.RPCLockConflictError
	if errors.As(err, &conflict) {
		return ErrTryAgain
	}
	return mapOpenError(err)
}
