package gym

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex"
)

type Controller struct {
	address  string
	cache    *blobcache.Cache
	registry *dex.Registry
	client   *dex.Client
	flow     *GymFlow
}

func NewController(address, cacheDir string) (*Controller, error) {
	flow := &GymFlow{}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return nil, err
	}
	client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
	if err != nil {
		return nil, errors.Join(err, cache.Close())
	}
	return &Controller{address: address, cache: cache, registry: registry, client: client, flow: flow}, nil
}

func (c *Controller) Shutdown() error {
	return errors.Join(c.client.Close(), c.cache.Close())
}

// Serve runs the pull Worker until ctx is canceled or the Worker exits.
func (c *Controller) Serve(ctx context.Context, onReady func()) error {
	worker, err := dex.NewWorker(c.registry, c.cache, dex.WorkerOptions{
		FlowServiceAddress: c.address,
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 32},
	})
	if err != nil {
		return err
	}
	done := make(chan error, 1)
	go func() { done <- worker.Start() }()
	startup, cancel := context.WithTimeout(ctx, 30*time.Second)
	err = worker.WaitPullRegistered(startup)
	cancel()
	if err == nil {
		onReady()
		select {
		case <-ctx.Done():
		case err = <-done:
			return err
		}
	}
	stop, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stopErr := worker.Stop(stop)
	select {
	case runErr := <-done:
		return errors.Join(err, stopErr, runErr)
	case <-stop.Done():
		return errors.Join(err, stopErr, stop.Err())
	}
}

type GymState struct {
	FlowID       string `json:"flow_id"`
	RunID        string `json:"run_id"`
	FlowStatus   string `json:"flow_status"`
	GymStatus    string `json:"gym_status"`
	CheckInCount uint64 `json:"check_in_count"`
}

func (c *Controller) OpenGym(ctx context.Context, gymID, requestID string) (string, error) {
	id, err := flowID(gymID)
	if err != nil {
		return "", err
	}
	request := operationID("open", requestID)
	digest := sha256.Sum256([]byte(id + "/" + request))
	state, err := dex.InitialAttribute(gymLifecycle, lifecycle{
		Status: openStatus,
		Epoch:  hex.EncodeToString(digest[:16]),
	})
	if err != nil {
		return "", err
	}
	head, err := dex.InitialAttribute(logHead, logPosition{})
	if err != nil {
		return "", err
	}
	return c.client.StartFlow(ctx, c.flow, id, nil, dex.StartFlowOptions{
		Attributes:     []dex.InitialAttributeDef{state, head},
		RequestID:      &request,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
	})
}

func (c *Controller) Status(ctx context.Context, gymID string) (GymState, error) {
	id, err := flowID(gymID)
	if err != nil {
		return GymState{}, err
	}
	info, err := c.client.DescribeFlow(ctx, id)
	if err != nil {
		return GymState{}, err
	}
	var life lifecycle
	var head logPosition
	if _, err := c.client.GetAttributes(ctx, id,
		dex.ReadAttribute(gymLifecycle, &life), dex.ReadAttribute(logHead, &head)); err != nil {
		return GymState{}, err
	}
	return GymState{
		FlowID: id, RunID: info.RunID, FlowStatus: info.Status.String(),
		GymStatus: life.Status, CheckInCount: head.Count,
	}, nil
}

func (c *Controller) Register(ctx context.Context, gymID, requestID string, member Member) (Member, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Member{}, err
	}
	card, err := canonicalCard(member.CardNumber)
	if err != nil {
		return Member{}, err
	}
	member.CardNumber = card
	member, err = canonicalMember(member)
	if err != nil {
		return Member{}, err
	}
	return invokeMemberChange(ctx, c.client, id, card, operationID("register", requestID), c.flow.RegisterMember, member)
}

func (c *Controller) Update(ctx context.Context, gymID, rawCard, requestID string, patch MemberPatch) (Member, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Member{}, err
	}
	card, err := canonicalCard(rawCard)
	if err != nil {
		return Member{}, err
	}
	return invokeMemberChange(ctx, c.client, id, card, operationID("update", requestID), c.flow.UpdateMember,
		memberChange{Card: card, Patch: patch})
}

func invokeMemberChange[Input any](ctx context.Context, client *dex.Client, id, card, request string,
	rpc dex.RPC[Input, actionReply[Member]], input Input) (Member, error) {
	var reply actionReply[Member]
	err := client.InvokeRPCWithOptions(ctx, id, rpc, input, &reply, dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(members, card)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{members.Load(card)},
		RequestID:                 &request,
	})
	if lockConflict(err) {
		return Member{}, ErrMemberBusy
	}
	if err != nil {
		return Member{}, err
	}
	return reply.result()
}

func (c *Controller) Member(ctx context.Context, gymID, rawCard string) (Member, error) {
	id, err := flowID(gymID)
	if err != nil {
		return Member{}, err
	}
	card, err := canonicalCard(rawCard)
	if err != nil {
		return Member{}, err
	}
	var member Member
	var life lifecycle
	result, err := c.client.GetAttributes(ctx, id,
		dex.ReadAttribute(gymLifecycle, &life),
		dex.ReadAttributeMapInstance(members, card, &member))
	if err != nil {
		return Member{}, err
	}
	if life.Status != openStatus {
		return Member{}, ErrGymClosed
	}
	if !result.IsMapInstanceSet(members, card) {
		return Member{}, ErrMemberMissing
	}
	return member, nil
}

func (c *Controller) CheckIn(ctx context.Context, gymID, rawCard, requestID string) (CheckIn, error) {
	id, err := flowID(gymID)
	if err != nil {
		return CheckIn{}, err
	}
	card, err := canonicalCard(rawCard)
	if err != nil {
		return CheckIn{}, err
	}
	request := operationID("check-in", requestID)
	var reply actionReply[CheckIn]
	err = retryLock(ctx, func() error {
		return c.client.InvokeRPCWithOptions(ctx, id, c.flow.RecordCheckIn, card, &reply, dex.RPCInvokeOptions{
			RequestID:                 &request,
			LoadAttributeMapInstances: []dex.AttributeMapLoad{members.Load(card)},
		})
	})
	if err != nil {
		return CheckIn{}, err
	}
	return reply.result()
}

func (c *Controller) CloseGym(ctx context.Context, gymID, requestID string) (GymState, error) {
	id, err := flowID(gymID)
	if err != nil {
		return GymState{}, err
	}
	request := operationID("close", requestID)
	err = retryLock(ctx, func() error {
		return c.client.InvokeRPCWithOptions(ctx, id, c.flow.CloseGym, nil, nil,
			dex.RPCInvokeOptions{RequestID: &request})
	})
	if err != nil {
		var inactive *dex.FlowNotActiveOrNotFoundError
		var closing *dex.FlowClosingError
		if !errors.As(err, &inactive) && !errors.As(err, &closing) {
			return GymState{}, err
		}
	}
	result, err := c.client.WaitForFlow(ctx, id, dex.WaitForFlowOptions{})
	if err != nil {
		return GymState{}, err
	}
	if result.Status != dex.FlowCompleted {
		return GymState{}, fmt.Errorf("gym Flow ended with status %s", result.Status)
	}
	state, err := c.Status(ctx, gymID)
	if err == nil && state.GymStatus != closedStatus {
		return GymState{}, errors.New("gym Flow ended without closing its directory and log")
	}
	return state, err
}

func operationID(action, requestID string) string {
	if requestID == "" {
		requestID = uuid.NewString()
	}
	return action + "/" + requestID
}

func lockConflict(err error) bool {
	var conflict *dex.RPCLockConflictError
	return errors.As(err, &conflict)
}

func retryLock(ctx context.Context, invoke func() error) error {
	for delay := 5 * time.Millisecond; ; delay = min(2*delay, 100*time.Millisecond) {
		err := invoke()
		if !lockConflict(err) {
			return err
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}
