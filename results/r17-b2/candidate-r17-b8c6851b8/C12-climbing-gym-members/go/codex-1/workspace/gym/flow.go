package gym

import (
	"errors"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	gymReady      = dex.DefineAttribute[bool]("gym-ready")
	closeRequests = dex.DefineChannel[dex.None]("close-requests")
)

type GymFlow struct {
	dex.FlowDefaults
	store *Store
}

func (f *GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openGym{store: f.store}),
		dex.DefineStep(closeGym{store: f.store}),
	}
}

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{gymReady},
		Channels:   []dex.ChannelDef{closeRequests},
	}
}

func (f *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RegisterMember, nil),
		dex.DefineRPC(f.GetMember, nil),
		dex.DefineRPC(f.UpdateMember, nil),
		dex.DefineRPC(f.RecordCheckIn, nil),
		dex.DefineRPC(f.ListCheckIns, nil),
		dex.DefineRPC(f.RequestClosure, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
	}
}

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Open the gym directory and check-in log."
type openGym struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	store *Store
}

func (s openGym) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	if err := s.store.changeLifecycle(ctx, ctx.RunID(), true); err != nil {
		return nil, err
	}
	if err := gymReady.Set(ctx, true); err != nil {
		return nil, err
	}
	return dex.GoTo(closeGym{}, nil), nil
}

// dex:group group-id:lifecycle group-label:"Gym lifecycle"
// dex:explanation text:"Wait for the gym to leave the chain, then close both collections."
type closeGym struct {
	dex.StepDefaults
	store *Store
}

func (closeGym) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(closeRequests.ForOne()), nil
}

func (s closeGym) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	if err := s.store.changeLifecycle(ctx, ctx.RunID(), false); err != nil {
		return nil, err
	}
	if err := gymReady.Set(ctx, false); err != nil {
		return nil, err
	}
	return dex.ForceComplete(nil), nil
}

func (*GymFlow) RequestClosure(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := closeRequests.Publish(ctx, nil); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func response[T any](value T, err error) (*dex.RPCResult[Result[T]], error) {
	var rejection Rejection
	if err != nil && !errors.As(err, &rejection) {
		return nil, err
	}
	return &dex.RPCResult[Result[T]]{Output: Result[T]{Value: value, Rejection: rejection}}, nil
}

func (f *GymFlow) RegisterMember(ctx dex.Context, input Registration) (*dex.RPCResult[Result[Member]], error) {
	card, err := normalizeCard(input.CardNumber)
	if err != nil {
		return response(Member{}, err)
	}
	if err := validateOperation(input.OperationID); err != nil {
		return response(Member{}, err)
	}
	input.CardNumber = card
	member := Member{
		CardNumber:     card,
		Name:           input.Name,
		Tier:           input.Tier,
		WaiverSignedOn: input.WaiverSignedOn,
		BelayCertified: input.BelayCertified,
		Revision:       1,
	}
	if err := member.validate(); err != nil {
		return response(Member{}, err)
	}
	return response(memberMutation(ctx, f.store, ctx.RunID(), card, "register", input.OperationID, input, func(_ Member, found bool) (Member, error) {
		if found {
			return Member{}, ErrDuplicateMember
		}
		return member, nil
	}))
}

func (f *GymFlow) GetMember(ctx dex.Context, rawCard string) (*dex.RPCResult[Result[Member]], error) {
	card, err := normalizeCard(rawCard)
	if err != nil {
		return response(Member{}, err)
	}
	return response(f.store.getMember(ctx, ctx.RunID(), card))
}

func (f *GymFlow) UpdateMember(ctx dex.Context, input Update) (*dex.RPCResult[Result[Member]], error) {
	card, err := normalizeCard(input.CardNumber)
	if err != nil {
		return response(Member{}, err)
	}
	if err := validateOperation(input.OperationID); err != nil {
		return response(Member{}, err)
	}
	input.CardNumber = card
	return response(memberMutation(ctx, f.store, ctx.RunID(), card, "update", input.OperationID, input, func(current Member, found bool) (Member, error) {
		if !found {
			return Member{}, ErrMemberNotFound
		}
		return input.apply(current)
	}))
}

func (f *GymFlow) RecordCheckIn(ctx dex.Context, input Visit) (*dex.RPCResult[Result[CheckIn]], error) {
	card, err := normalizeCard(input.CardNumber)
	if err != nil {
		return response(CheckIn{}, err)
	}
	if err := validateOperation(input.OperationID); err != nil {
		return response(CheckIn{}, err)
	}
	input.CardNumber = card
	return response(f.store.appendCheckIn(ctx, ctx.RunID(), input))
}

func (f *GymFlow) ListCheckIns(ctx dex.Context, cursor string) (*dex.RPCResult[Result[Page]], error) {
	return response(f.store.readPage(ctx, ctx.RunID(), cursor))
}

func (*GymFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*GymFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
