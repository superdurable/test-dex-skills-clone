package gym

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	Members       = dex.DefineAttributeMap[Member]("members")
	GymStatus     = dex.DefineAttribute[string]("gym-status")
	LogHeadState  = dex.DefineAttribute[LogState]("log-state")
	LogChunks     = dex.DefineAttributeMap[[]CheckIn]("log-chunks")
	CheckIns      = dex.DefineChannel[CheckIn]("check-ins")
	CloseRequests = dex.DefineChannel[string]("close-requests")
)

type LogState struct {
	NextSeq          int64 `json:"nextSeq"`
	SegmentsArchived int   `json:"segmentsArchived"`
}

type GymSpec struct {
	GymID string `json:"gymId"`
}
type Tick struct{}

// ---------------------------------------------------------------- directory shard

// MemberDirectoryFlow holds one shard of a gym's members. It has no Steps: it
// is only a keyed store with RPCs. Each member is its own map instance, and
// every write locks and loads exactly that instance.
type MemberDirectoryFlow struct{ dex.FlowDefaults }

func (*MemberDirectoryFlow) GetSteps() []dex.StepDef { return nil }
func (*MemberDirectoryFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{Members}}
}
func (f *MemberDirectoryFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RegisterMember, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(f.UpdateMember, &dex.RPCOptions{IsTransactional: true}),
	}
}

type MemberReply struct {
	Status string `json:"status"` // ok, exists, notfound
	Member Member `json:"member"`
}

func (*MemberDirectoryFlow) RegisterMember(ctx dex.Context, m Member) (*dex.RPCResult[MemberReply], error) {
	cur, err := Members.Get(ctx, m.Card)
	var nf *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[MemberReply]{Output: MemberReply{Status: "exists", Member: cur}}, nil
	}
	if !errors.As(err, &nf) {
		return nil, err
	}
	if err := Members.Set(ctx, m.Card, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberReply]{Output: MemberReply{Status: "ok", Member: m}}, nil
}

type UpdateRequest struct {
	Card  string      `json:"card"`
	Patch MemberPatch `json:"patch"`
}

func (*MemberDirectoryFlow) UpdateMember(ctx dex.Context, r UpdateRequest) (*dex.RPCResult[MemberReply], error) {
	cur, err := Members.Get(ctx, r.Card)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return &dex.RPCResult[MemberReply]{Output: MemberReply{Status: "notfound"}}, nil
	}
	if err != nil {
		return nil, err
	}
	p := r.Patch
	if p.Name != nil {
		cur.Name = *p.Name
	}
	if p.Tier != nil {
		cur.Tier = *p.Tier
	}
	if p.WaiverSigned != nil {
		cur.WaiverSigned = *p.WaiverSigned
	}
	if p.BelayCertified != nil {
		cur.BelayCertified = *p.BelayCertified
	}
	if err := Members.Set(ctx, r.Card, cur); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberReply]{Output: MemberReply{Status: "ok", Member: cur}}, nil
}

// ---------------------------------------------------------------- log segment

// LogSegmentFlow is an immutable archive: its chunks are written atomically
// with the Flow's creation.
type LogSegmentFlow struct{ dex.FlowDefaults }

func (*LogSegmentFlow) GetSteps() []dex.StepDef { return nil }
func (*LogSegmentFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{LogChunks}}
}

// ---------------------------------------------------------------- gym

type GymFlow struct {
	dex.FlowDefaults
	client func() *dex.Client
	dir    *MemberDirectoryFlow
	seg    *LogSegmentFlow
}

func NewGymFlow(client func() *dex.Client, dir *MemberDirectoryFlow, seg *LogSegmentFlow) *GymFlow {
	return &GymFlow{client: client, dir: dir, seg: seg}
}

func (f *GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openGym{flow: f}),
		dex.DefineStep(appendCheckIns{}),
		dex.DefineStep(archiveSegment{flow: f}),
		dex.DefineStep(closeGym{flow: f}),
	}
}
func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{GymStatus, LogHeadState, LogChunks},
		Channels:   []dex.ChannelDef{CheckIns, CloseRequests},
	}
}
func (f *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RecordCheckIn, nil),
		dex.DefineRPC(f.RequestClose, nil),
	}
}

// RecordCheckIn publishes only; concurrent desks never conflict. The single
// appendCheckIns Step assigns the sequence numbers.
func (*GymFlow) RecordCheckIn(ctx dex.Context, c CheckIn) (*dex.RPCResult[dex.None], error) {
	if err := CheckIns.Publish(ctx, c); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*GymFlow) RequestClose(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if err := CloseRequests.Publish(ctx, "close"); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func startShardOptions(requestID string, attrs ...dex.InitialAttributeDef) dex.StartFlowOptions {
	rid := requestID
	return dex.StartFlowOptions{
		RequestID:      &rid,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		Attributes:     attrs,
	}
}

// openGym starts the directory shards. Each start has a stable request ID, so
// a retry of this Step never creates a second shard.
type openGym struct {
	dex.StepDefaultsNoWaitFor[GymSpec]
	flow *GymFlow
}

func (s openGym) Execute(ctx dex.Context, spec GymSpec) (*dex.StepDecision, error) {
	client := s.flow.client()
	for i := 0; i < DirectoryShards; i++ {
		id := ShardFlowID(spec.GymID, i)
		if _, err := client.StartFlow(ctx, s.flow.dir, id, nil, startShardOptions(id+"/open")); err != nil {
			return nil, err
		}
	}
	if err := LogHeadState.Set(ctx, LogState{}); err != nil {
		return nil, err
	}
	if err := GymStatus.Set(ctx, "open"); err != nil {
		return nil, err
	}
	return dex.GoTo(appendCheckIns{}, Tick{}), nil
}

// appendCheckIns is the only writer of the log head.
type appendCheckIns struct{ dex.StepDefaults }

func (appendCheckIns) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{LogChunks.Load("open")}}
}
func (appendCheckIns) WaitFor(_ dex.Context, _ Tick) (*dex.Wait, error) {
	return dex.AnyOf(CloseRequests.ForOne(), CheckIns.AtLeastAtMost(1, 100)), nil
}
func (appendCheckIns) Execute(ctx dex.Context, _ Tick) (*dex.StepDecision, error) {
	closes, err := CloseRequests.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(closes) > 0 {
		return dex.GoTo(closeGym{}, Tick{}), nil
	}
	msgs, err := CheckIns.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	state, err := LogHeadState.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	open, err := LogChunks.Get(ctx, "open")
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	for _, m := range msgs {
		m.Seq = state.NextSeq
		state.NextSeq++
		open = append(open, m)
		if len(open) == chunkSize {
			if err := LogChunks.Set(ctx, chunkKey(m.Seq/chunkSize), open); err != nil {
				return nil, err
			}
			open = nil
		}
	}
	if open == nil {
		open = []CheckIn{}
	}
	if err := LogChunks.Set(ctx, "open", open); err != nil {
		return nil, err
	}
	if err := LogHeadState.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.NextSeq/chunkSize-int64(state.SegmentsArchived*chunksPerSeg) >= chunksPerSeg {
		return dex.GoTo(archiveSegment{}, Tick{}), nil
	}
	return dex.GoTo(appendCheckIns{}, Tick{}), nil
}

// archiveSegment moves 50 full chunks into an immutable LogSegmentFlow, then
// deletes them from the gym in the same commit that advances SegmentsArchived.
// The segment exists before the chunks disappear.
type archiveSegment struct {
	dex.StepDefaultsNoWaitFor[Tick]
	flow *GymFlow
}

func (archiveSegment) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMaps: []dex.AttributeDef{LogChunks}}
}
func (s archiveSegment) Execute(ctx dex.Context, _ Tick) (*dex.StepDecision, error) {
	state, err := LogHeadState.Get(ctx)
	if err != nil {
		return nil, err
	}
	seg := state.SegmentsArchived
	var initial []dex.InitialAttributeDef
	var keys []string
	for c := int64(seg * chunksPerSeg); c < int64((seg+1)*chunksPerSeg); c++ {
		k := chunkKey(c)
		v, err := LogChunks.Get(ctx, k)
		if err != nil {
			return nil, fmt.Errorf("chunk %s: %w", k, err)
		}
		a, err := dex.InitialAttributeMapValue(LogChunks, k, v)
		if err != nil {
			return nil, err
		}
		initial = append(initial, a)
		keys = append(keys, k)
	}
	id := SegmentFlowID(strings.TrimPrefix(ctx.FlowID(), "gym-"), seg)
	if _, err := s.flow.client().StartFlow(ctx, s.flow.seg, id, nil, startShardOptions(id+"/archive", initial...)); err != nil {
		return nil, err
	}
	for _, k := range keys {
		if err := LogChunks.Delete(ctx, k); err != nil {
			return nil, err
		}
	}
	state.SegmentsArchived++
	if err := LogHeadState.Set(ctx, state); err != nil {
		return nil, err
	}
	if state.NextSeq/chunkSize-int64(state.SegmentsArchived*chunksPerSeg) >= chunksPerSeg {
		return dex.GoTo(archiveSegment{}, Tick{}), nil
	}
	return dex.GoTo(appendCheckIns{}, Tick{}), nil
}

// closeGym closes the gym as a whole: every shard and segment, then the gym.
type closeGym struct {
	dex.StepDefaultsNoWaitFor[Tick]
	flow *GymFlow
}

func (s closeGym) Execute(ctx dex.Context, _ Tick) (*dex.StepDecision, error) {
	gymID := strings.TrimPrefix(ctx.FlowID(), "gym-")
	state, err := LogHeadState.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	// Mark closing first so lookups refuse while children stop.
	if err := GymStatus.Set(ctx, "closed"); err != nil {
		return nil, err
	}
	var ids []string
	for i := 0; i < DirectoryShards; i++ {
		ids = append(ids, ShardFlowID(gymID, i))
	}
	for i := 0; i < state.SegmentsArchived; i++ {
		ids = append(ids, SegmentFlowID(gymID, i))
	}
	client := s.flow.client()
	for _, id := range ids {
		err := client.StopFlow(ctx, id, dex.StopOptions{Type: dex.TerminateFlow, Reason: "gym left the chain"})
		var na *dex.FlowNotActiveOrNotFoundError
		var cl *dex.FlowClosingError
		if err != nil && !errors.As(err, &na) && !errors.As(err, &cl) {
			return nil, err
		}
	}
	return dex.ForceComplete("closed"), nil
}

var _ = context.Background
var _ = time.Second
