package gym

import (
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	openStatus    = "open"
	closingStatus = "closing"
	closedStatus  = "closed"
	tailKey       = "tail"
)

var (
	gymLifecycle = dex.DefineAttribute[lifecycle]("gym-lifecycle")
	members      = dex.DefineAttributeMap[Member]("members")
	logHead      = dex.DefineAttribute[logPosition]("log-position")
	logChunks    = dex.DefineAttributeMap[[]logEntry]("check-in-chunks")
	departure    = dex.DefineChannel[bool]("gym-departure")
)

type GymFlow struct {
	dex.FlowDefaults
}

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{gymLifecycle, members, logHead, logChunks},
		Channels:   []dex.ChannelDef{departure},
	}
}

func (*GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(awaitDeparture{})}
}

func (f *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
		dex.DefineRPC(f.RegisterMember, nil),
		dex.DefineRPC(f.UpdateMember, nil),
		dex.DefineRPC(f.RecordCheckIn, &dex.RPCOptions{
			LockAttributes:            []dex.AttributeLock{dex.LockAttribute(logHead)},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{logChunks.Load(tailKey)},
		}),
		dex.DefineRPC(f.CloseGym, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(gymLifecycle)},
		}),
	}
}

// The graph requires both views. Staff read state through the controller.
func (*GymFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*GymFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Keep the directory and check-in log open until the gym leaves the chain."
type awaitDeparture struct {
	dex.StepDefaults
}

func (awaitDeparture) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(gymLifecycle)}}
}

func (awaitDeparture) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(departure.ForOne()), nil
}

func (awaitDeparture) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	state, err := gymLifecycle.Get(ctx)
	if err != nil {
		return nil, err
	}
	state.Status = closedStatus
	if err := gymLifecycle.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(nil), nil
}

func (*GymFlow) CloseGym(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	state, err := gymLifecycle.Get(ctx)
	if err != nil {
		return nil, err
	}
	if state.Status == openStatus {
		state.Status = closingStatus
		if err := gymLifecycle.Set(ctx, state); err != nil {
			return nil, err
		}
		if err := departure.Publish(ctx, true); err != nil {
			return nil, err
		}
	}
	return &dex.RPCResult[dex.None]{}, nil
}

type memberChange struct {
	Card  string      `json:"card"`
	Patch MemberPatch `json:"patch"`
}

type actionReply[T any] struct {
	Value   T      `json:"value"`
	Problem string `json:"problem,omitempty"`
}

const (
	gymClosedProblem     = "gym_closed"
	memberExistsProblem  = "member_exists"
	memberMissingProblem = "member_missing"
)

func openForWork(ctx dex.Context) (bool, error) {
	state, err := gymLifecycle.Get(ctx)
	return state.Status == openStatus, err
}

func (*GymFlow) RegisterMember(ctx dex.Context, input Member) (*dex.RPCResult[actionReply[Member]], error) {
	open, err := openForWork(ctx)
	if err != nil {
		return nil, err
	}
	if !open {
		return actionResult(Member{}, gymClosedProblem), nil
	}
	card, err := canonicalCard(input.CardNumber)
	if err != nil {
		return nil, err
	}
	input.CardNumber = card
	member, err := canonicalMember(input)
	if err != nil {
		return nil, err
	}
	if _, err := members.Get(ctx, card); err == nil {
		return actionResult(Member{}, memberExistsProblem), nil
	} else if !missingAttribute(err) {
		return nil, err
	}
	if err := members.Set(ctx, card, member); err != nil {
		return nil, err
	}
	return actionResult(member, ""), nil
}

func (*GymFlow) UpdateMember(ctx dex.Context, input memberChange) (*dex.RPCResult[actionReply[Member]], error) {
	open, err := openForWork(ctx)
	if err != nil {
		return nil, err
	}
	if !open {
		return actionResult(Member{}, gymClosedProblem), nil
	}
	card, err := canonicalCard(input.Card)
	if err != nil {
		return nil, err
	}
	member, err := members.Get(ctx, card)
	if missingAttribute(err) {
		return actionResult(Member{}, memberMissingProblem), nil
	}
	if err != nil {
		return nil, err
	}
	input.Patch.apply(&member)
	member, err = canonicalMember(member)
	if err != nil {
		return nil, err
	}
	if err := members.Set(ctx, card, member); err != nil {
		return nil, err
	}
	return actionResult(member, ""), nil
}

func (*GymFlow) RecordCheckIn(ctx dex.Context, input string) (*dex.RPCResult[actionReply[CheckIn]], error) {
	open, err := openForWork(ctx)
	if err != nil {
		return nil, err
	}
	if !open {
		return actionResult(CheckIn{}, gymClosedProblem), nil
	}
	card, err := canonicalCard(input)
	if err != nil {
		return nil, err
	}
	if _, err := members.Get(ctx, card); missingAttribute(err) {
		return actionResult(CheckIn{}, memberMissingProblem), nil
	} else if err != nil {
		return nil, err
	}
	head, err := logHead.Get(ctx)
	if err != nil {
		return nil, err
	}
	tail, err := logChunks.Get(ctx, tailKey)
	if err != nil && !missingAttribute(err) {
		return nil, err
	}
	if uint64(len(tail)) != head.Count%PageSize {
		return nil, errors.New("check-in tail and log position disagree")
	}

	entry := logEntry{Card: card, Micros: max(time.Now().UnixMicro(), head.LastMicros)}
	tail = append(tail, entry)
	if len(tail) == PageSize {
		if err := logChunks.Set(ctx, sealedChunkKey(head.Count/PageSize), tail); err != nil {
			return nil, err
		}
		if err := logChunks.Delete(ctx, tailKey); err != nil {
			return nil, err
		}
	} else if err := logChunks.Set(ctx, tailKey, tail); err != nil {
		return nil, err
	}
	head.Count++
	head.LastMicros = entry.Micros
	if err := logHead.Set(ctx, head); err != nil {
		return nil, err
	}
	return actionResult(entry.checkIn(), ""), nil
}

func sealedChunkKey(index uint64) string {
	return strconv.FormatUint(index, 10)
}

func missingAttribute(err error) bool {
	var missing *dex.AttributeNotFoundError
	return errors.As(err, &missing)
}

func actionResult[T any](value T, problem string) *dex.RPCResult[actionReply[T]] {
	return &dex.RPCResult[actionReply[T]]{Output: actionReply[T]{Value: value, Problem: problem}}
}

func (r actionReply[T]) result() (T, error) {
	switch r.Problem {
	case "":
		return r.Value, nil
	case gymClosedProblem:
		return r.Value, ErrGymClosed
	case memberExistsProblem:
		return r.Value, ErrMemberExists
	case memberMissingProblem:
		return r.Value, ErrMemberMissing
	default:
		return r.Value, fmt.Errorf("unknown gym action error %q", r.Problem)
	}
}
