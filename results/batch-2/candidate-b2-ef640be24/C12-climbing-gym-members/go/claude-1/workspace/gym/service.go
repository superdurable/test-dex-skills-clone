package gym

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ErrTryAgain tells the caller that another update of the same member is in
// flight and this one was not applied. Repeat the call.
var ErrTryAgain = errors.New("member is being updated by someone else; try again")

// ErrGymNotOpen means the gym has no open run.
var ErrGymNotOpen = errors.New("gym is not open")

// Application is the Worker and the Client of the gym process.
type Application struct {
	cache        *blobcache.Cache
	worker       *dex.Worker
	client       *dex.Client
	flow         *GymFlow
	workerResult chan error
}

// StartApplication builds the Registry, Client, and pull Worker and waits for
// the Worker to register.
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
	app := &Application{cache: cache, worker: worker, client: client, flow: flow, workerResult: make(chan error, 1)}
	go func() { app.workerResult <- worker.Start() }()
	startup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := worker.WaitPullRegistered(startup); err != nil {
		return nil, errors.Join(err, app.Stop(context.Background()))
	}
	return app, nil
}

// Stop runs after the caller stopped admitting requests.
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

func gymFlowID(gymID string) string { return "gym-" + gymID }

// OpenGym starts the gym's run. It is safe to repeat with the same gym ID.
func (app *Application) OpenGym(ctx context.Context, gymID, name string) error {
	requestID := "open-" + gymFlowID(gymID)
	_, err := app.client.StartFlow(ctx, app.flow, gymFlowID(gymID), GymOpening{Name: name}, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	return err
}

// CloseGym closes the gym's run, which closes its directory and log.
func (app *Application) CloseGym(ctx context.Context, gymID, reason string) error {
	err := app.client.InvokeRPC(ctx, gymFlowID(gymID), app.flow.CloseGym, reason, nil)
	return mapRunError(err)
}

func memberOptions(card string) dex.RPCInvokeOptions {
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(Members, card)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{Members.Load(card)},
	}
}

// RegisterMember adds a member; Registered is false when the card is taken.
func (app *Application) RegisterMember(ctx context.Context, gymID string, input RegisterMemberInput) (RegisterMemberResult, error) {
	card, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return RegisterMemberResult{}, err
	}
	var result RegisterMemberResult
	err = app.client.InvokeRPCWithOptions(ctx, gymFlowID(gymID), app.flow.RegisterMember, input, &result, memberOptions(card))
	return result, mapRunError(err)
}

// UpdateMember changes a member. A concurrent update of the same member
// returns ErrTryAgain and changes nothing.
func (app *Application) UpdateMember(ctx context.Context, gymID string, input UpdateMemberInput) (UpdateMemberResult, error) {
	card, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return UpdateMemberResult{}, err
	}
	var result UpdateMemberResult
	err = app.client.InvokeRPCWithOptions(ctx, gymFlowID(gymID), app.flow.UpdateMember, input, &result, memberOptions(card))
	return result, mapRunError(err)
}

// GetMember reads exactly one member record without a Worker.
func (app *Application) GetMember(ctx context.Context, gymID, cardNumber string) (Member, bool, error) {
	card, err := CanonicalCardNumber(cardNumber)
	if err != nil {
		return Member{}, false, err
	}
	var member Member
	read, err := app.client.GetAttributes(ctx, gymFlowID(gymID), dex.ReadAttributeMapInstance(Members, card, &member))
	if err != nil {
		return Member{}, false, mapRunError(err)
	}
	return member, read.IsMapInstanceSet(Members, card), nil
}

// RecordCheckIn queues one check-in. At is the front desk's check-in time.
func (app *Application) RecordCheckIn(ctx context.Context, gymID, cardNumber string, at time.Time) (RecordCheckInResult, error) {
	var result RecordCheckInResult
	err := app.client.InvokeRPC(ctx, gymFlowID(gymID), app.flow.RecordCheckIn, CheckInRequest{CardNumber: cardNumber, At: at}, &result)
	return result, mapRunError(err)
}

// CheckInCountOf reads how many check-ins the log holds.
func (app *Application) CheckInCountOf(ctx context.Context, gymID string) (int64, error) {
	var count int64
	if _, err := app.client.GetAttributes(ctx, gymFlowID(gymID), dex.ReadAttribute(CheckInCount, &count)); err != nil {
		return 0, mapRunError(err)
	}
	return count, nil
}

// CheckInPage is one page of the log, newest first.
type CheckInPage struct {
	Entries []CheckIn `json:"entries"`
	// Before is the page's own token: reading it again returns the same entries.
	Before int64 `json:"before"`
	// NextBefore is the token of the next older page; nil on the oldest page.
	NextBefore *int64 `json:"nextBefore,omitempty"`
}

// ListCheckIns returns up to 100 entries with sequence below before, newest
// first. A nil before starts at the newest entry. The page covers a fixed
// sequence range, so repeating a token repeats the page even as entries arrive.
// It loads at most two chunks.
func (app *Application) ListCheckIns(ctx context.Context, gymID string, before *int64) (CheckInPage, error) {
	flowID := gymFlowID(gymID)
	var count int64
	if before == nil {
		if _, err := app.client.GetAttributes(ctx, flowID, dex.ReadAttribute(CheckInCount, &count)); err != nil {
			return CheckInPage{}, mapRunError(err)
		}
		before = &count
	}
	if *before < 0 {
		return CheckInPage{}, fmt.Errorf("before must not be negative")
	}
	high := *before
	low := max(high-CheckInChunkSize, 0)
	page := CheckInPage{Before: high}
	if low > 0 {
		next := low
		page.NextBefore = &next
	}
	if high == 0 {
		return page, nil
	}
	// The range [low, high) touches at most two aligned chunks. Read each
	// chunk's archive key and "current": the chunk may be archived between the
	// count read and this read, and filtering by sequence makes either form right.
	firstBase := low / CheckInChunkSize * CheckInChunkSize
	lastBase := (high - 1) / CheckInChunkSize * CheckInChunkSize
	var bases []int64
	for base := firstBase; base <= lastBase; base += CheckInChunkSize {
		bases = append(bases, base)
	}
	archived := make([]CheckInChunk, len(bases))
	var current CheckInChunk
	reads := []dex.AttributeRead{dex.ReadAttributeMapInstance(CheckInChunks, currentChunkKey, &current)}
	for index, base := range bases {
		reads = append(reads, dex.ReadAttributeMapInstance(CheckInChunks, ArchiveChunkKey(base), &archived[index]))
	}
	if _, err := app.client.GetAttributes(ctx, flowID, reads...); err != nil {
		return CheckInPage{}, mapRunError(err)
	}
	seen := map[int64]bool{}
	collect := func(chunk CheckInChunk) {
		for _, entry := range chunk.Entries {
			if entry.Sequence >= low && entry.Sequence < high && !seen[entry.Sequence] {
				seen[entry.Sequence] = true
				page.Entries = append(page.Entries, entry)
			}
		}
	}
	for _, chunk := range archived {
		collect(chunk)
	}
	collect(current)
	sort.Slice(page.Entries, func(i, j int) bool { return page.Entries[i].Sequence > page.Entries[j].Sequence })
	return page, nil
}

func mapRunError(err error) error {
	var conflict *dex.RPCLockConflictError
	var inactive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	switch {
	case err == nil:
		return nil
	case errors.As(err, &conflict):
		return ErrTryAgain
	case errors.As(err, &inactive), errors.As(err, &notFound):
		return ErrGymNotOpen
	}
	var invalid *dex.WorkerInvocationError
	if errors.As(err, &invalid) && strings.Contains(err.Error(), ErrInvalidMember.Error()) {
		return fmt.Errorf("%w: %v", ErrInvalidMember, err)
	}
	return err
}
