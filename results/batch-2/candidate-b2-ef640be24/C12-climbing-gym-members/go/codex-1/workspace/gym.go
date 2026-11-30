package main

import (
	"errors"
	"fmt"
	"hash/fnv"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// One GymFlow owns all records for one gym. Partition count and hash are persistent schema.
const partitions = 4096
const pageSize = 100

type Member struct {
	Card           string `json:"card"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverDate     string `json:"waiverDate"`
	BelayCertified bool   `json:"belayCertified"`
	Version        uint64 `json:"version"`
}
type MemberUpdate struct {
	Member          Member `json:"member"`
	ExpectedVersion uint64 `json:"expectedVersion"`
}
type Bucket struct {
	Members map[string]Member `json:"members"`
}
type CheckIn struct {
	Close    bool      `json:"close,omitempty"`
	Card     string    `json:"card"`
	Time     time.Time `json:"time"`
	Sequence uint64    `json:"sequence"`
}
type LogState struct {
	Next uint64 `json:"next"`
}
type Chunk struct {
	Entries []CheckIn `json:"entries"`
}
type Page struct {
	Token   string    `json:"token"`
	Entries []CheckIn `json:"entries"`
	Next    string    `json:"next,omitempty"`
}

var members = dex.DefineAttributeMap[Bucket]("members")
var logState = dex.DefineAttribute[LogState]("log_state")
var chunks = dex.DefineAttributeMap[Chunk]("checkin_chunks")
var closing = dex.DefineAttribute[bool]("closing")
var arrivals = dex.DefineChannel[CheckIn]("checkins")

type GymFlow struct{ dex.FlowDefaults }

func (*GymFlow) GetSteps() []dex.StepDef { return []dex.StepDef{dex.DefineStartStep(recordCheckins{})} }
func (g *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(g.SaveMember, nil), dex.DefineRPC(g.GetMember, nil), dex.DefineRPC(g.CheckIn, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(closing)}}), dex.DefineRPC(g.CloseGym, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(closing)}}), dex.DefineRPC(g.GetHead, nil), dex.DefineRPC(g.GetPage, nil), dex.DefineRPC(g.GetDexSummary, nil), dex.DefineRPC(g.GetDexDisplay, nil)}
}
func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{members, logState, chunks, closing}, Channels: []dex.ChannelDef{arrivals}}
}
func cardKey(s string) (string, string, error) {
	s = strings.ToUpper(strings.TrimSpace(s))
	if s == "" {
		return "", "", fmt.Errorf("card required")
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(s))
	return s, fmt.Sprintf("p%04d", h.Sum32()%partitions), nil
}
func (*GymFlow) SaveMember(ctx dex.Context, in MemberUpdate) (*dex.RPCResult[Member], error) {
	key, part, err := cardKey(in.Member.Card)
	if err != nil {
		return nil, err
	}
	b, err := members.Get(ctx, part)
	if err != nil {
		var nf *dex.AttributeNotFoundError
		if !errors.As(err, &nf) {
			return nil, err
		}
		b = Bucket{Members: map[string]Member{}}
	}
	if b.Members == nil {
		b.Members = map[string]Member{}
	}
	old, exists := b.Members[key]
	if (!exists && in.ExpectedVersion != 0) || (exists && old.Version != in.ExpectedVersion) {
		return nil, fmt.Errorf("member version conflict; read and retry")
	}
	if strings.TrimSpace(in.Member.Name) == "" || strings.TrimSpace(in.Member.Tier) == "" {
		return nil, fmt.Errorf("name and tier required")
	}
	if _, err = time.Parse("2006-01-02", in.Member.WaiverDate); err != nil {
		return nil, fmt.Errorf("waiverDate must be YYYY-MM-DD")
	}
	in.Member.Card = key
	in.Member.Version = in.ExpectedVersion + 1
	b.Members[key] = in.Member
	if err = members.Set(ctx, part, b); err != nil {
		return nil, err
	}
	return &dex.RPCResult[Member]{Output: in.Member}, nil
}
func (*GymFlow) GetMember(ctx dex.Context, card string) (*dex.RPCResult[Member], error) {
	key, part, err := cardKey(card)
	if err != nil {
		return nil, err
	}
	b, err := members.Get(ctx, part)
	if err != nil {
		return nil, err
	}
	m, ok := b.Members[key]
	if !ok {
		return nil, fmt.Errorf("member not found")
	}
	return &dex.RPCResult[Member]{Output: m}, nil
}
func (*GymFlow) CheckIn(ctx dex.Context, in CheckIn) (*dex.RPCResult[dex.None], error) {
	closed, err := closing.Get(ctx)
	if err != nil {
		return nil, err
	}
	if closed {
		return nil, fmt.Errorf("gym is closing")
	}
	in.Close = false
	key, _, err := cardKey(in.Card)
	if err != nil {
		return nil, err
	}
	if in.Time.IsZero() {
		return nil, fmt.Errorf("check-in time required")
	}
	in.Card = key
	in.Sequence = 0
	if err = arrivals.Publish(ctx, in); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*GymFlow) CloseGym(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	closed, err := closing.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !closed {
		if err = closing.Set(ctx, true); err != nil {
			return nil, err
		}
		if err = arrivals.Publish(ctx, CheckIn{Close: true}); err != nil {
			return nil, err
		}
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*GymFlow) GetHead(ctx dex.Context, _ dex.None) (*dex.RPCResult[uint64], error) {
	s, err := logState.Get(ctx)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[uint64]{Output: s.Next - 1}, nil
}
func chunkKey(seq uint64) string { return fmt.Sprintf("%020d", (seq-1)/pageSize*pageSize+1) }

// dex:invocation-load attribute-map:checkin_chunks
// GetPage uses a fixed upper sequence as a snapshot; subsequent appends cannot change it.
func (*GymFlow) GetPage(ctx dex.Context, upper uint64) (*dex.RPCResult[Page], error) {
	if upper == 0 {
		return &dex.RPCResult[Page]{Output: Page{Token: "0", Entries: []CheckIn{}}}, nil
	}
	s, err := logState.Get(ctx)
	if err != nil {
		return nil, err
	}
	if upper >= s.Next {
		return nil, fmt.Errorf("invalid page token")
	}
	lower := uint64(1)
	if upper >= pageSize {
		lower = upper - pageSize + 1
	}
	p := Page{Token: strconv.FormatUint(upper, 10), Entries: []CheckIn{}}
	for n := upper; ; n-- {
		key := chunkKey(n)
		if key == chunkKey(s.Next) {
			key = "current"
		}
		c, e := chunks.Get(ctx, key)
		if e != nil {
			return nil, e
		}
		i := int((n - 1) % pageSize)
		if i >= len(c.Entries) {
			return nil, fmt.Errorf("missing check-in %d", n)
		}
		p.Entries = append(p.Entries, c.Entries[i])
		if n == lower {
			break
		}
	}
	if lower > 1 {
		p.Next = strconv.FormatUint(lower-1, 10)
	}
	return &dex.RPCResult[Page]{Output: p}, nil
}

// dex:group group-id:checkins group-label:"Check-ins"
// dex:explanation text:"Records queued check-ins in arrival order."
type recordCheckins struct{ dex.StepDefaults }

func (recordCheckins) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{chunks.Load("current")}}
}
func (recordCheckins) WaitFor(ctx dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(arrivals.ForOne()), nil
}
func (recordCheckins) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	vals, err := arrivals.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	s, err := logState.Get(ctx)
	if err != nil {
		return nil, err
	}
	c, err := chunks.Get(ctx, "current")
	if err != nil {
		return nil, err
	}
	closeRequested := false
	for _, v := range vals {
		if v.Close {
			closeRequested = true
			continue
		}
		v.Sequence = s.Next
		s.Next++
		c.Entries = append(c.Entries, v)
		if len(c.Entries) == pageSize {
			if err = chunks.Set(ctx, chunkKey(v.Sequence), c); err != nil {
				return nil, err
			}
			c = Chunk{Entries: []CheckIn{}}
		}
	}
	if err = chunks.Set(ctx, "current", c); err != nil {
		return nil, err
	}
	if err = logState.Set(ctx, s); err != nil {
		return nil, err
	}
	if closeRequested {
		return dex.GracefulComplete(nil), nil
	}
	return dex.GoTo(recordCheckins{}, nil), nil
}

// dex:field attribute-key:log_state value-type:json editable:false description:"Recorded check-ins"
func (*GymFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	s, e := logState.Get(ctx)
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"log_state": s}}, nil
}

// dex:field attribute-key:log_state value-type:json editable:false description:"Recorded check-ins"
func (g *GymFlow) GetDexDisplay(ctx dex.Context, n dex.None) (*dex.RPCResult[map[string]any], error) {
	s, e := logState.Get(ctx)
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"log_state": s}}, nil
}
