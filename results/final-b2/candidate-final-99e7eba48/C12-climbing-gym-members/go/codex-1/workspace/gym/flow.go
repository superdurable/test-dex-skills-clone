package gym

import (
	"errors"
	"fmt"
	"hash/fnv"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const PageSize uint64 = 100
const partitions = 4096

type Member struct {
	Card           string `json:"card"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverDate     string `json:"waiverDate"`
	BelayCertified bool   `json:"belayCertified"`
	Version        uint64 `json:"version"`
}
type MemberChange struct {
	Card            string  `json:"card"`
	ExpectedVersion uint64  `json:"expectedVersion"`
	Name            *string `json:"name,omitempty"`
	Tier            *string `json:"tier,omitempty"`
	WaiverDate      *string `json:"waiverDate,omitempty"`
	BelayCertified  *bool   `json:"belayCertified,omitempty"`
}
type MemberResult struct {
	Member   Member `json:"member"`
	Found    bool   `json:"found"`
	Conflict bool   `json:"conflict"`
}
type CheckIn struct {
	Card     string `json:"card"`
	Time     string `json:"time"`
	Sequence uint64 `json:"sequence"`
}
type Chunk struct {
	Entries []CheckIn `json:"entries"`
}
type LogState struct {
	Next uint64 `json:"next"`
}
type Page struct {
	Token   string    `json:"token"`
	Entries []CheckIn `json:"entries"`
	Next    string    `json:"next,omitempty"`
}

var Members = dex.DefineAttributeMap[map[string]Member]("members_v1")
var Chunks = dex.DefineAttributeMap[Chunk]("checkins_v1")
var State = dex.DefineAttribute[LogState]("log_state")
var CheckIns = dex.DefineChannel[CheckIn]("checkins")
var Closures = dex.DefineChannel[bool]("closures")

type GymFlow struct{ dex.FlowDefaults }

func (*GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(RecordCheckIns{}), dex.DefineStep(CloseGym{})}
}
func (f *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{dex.DefineRPC(f.ChangeMember, nil), dex.DefineRPC(f.GetMember, nil), dex.DefineRPC(f.CheckIn, nil), dex.DefineRPC(f.GetLogState, nil), dex.DefineRPC(f.GetPage, nil), dex.DefineRPC(f.Close, nil), dex.DefineRPC(f.GetDexSummary, nil), dex.DefineRPC(f.GetDexDisplay, nil)}
}
func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{Members, Chunks, State}, Channels: []dex.ChannelDef{CheckIns, Closures}}
}
func Canonical(card string) (string, error) {
	card = strings.ToUpper(strings.TrimSpace(card))
	if card == "" {
		return "", errors.New("card required")
	}
	for _, r := range card {
		if !(r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-') {
			return "", errors.New("card must contain ASCII letters, digits or hyphens")
		}
	}
	return card, nil
}
func Partition(card string) (string, error) {
	c, e := Canonical(card)
	if e != nil {
		return "", e
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(c))
	return fmt.Sprintf("p%04d", h.Sum32()%partitions), nil
}
func (*GymFlow) ChangeMember(ctx dex.Context, in MemberChange) (*dex.RPCResult[MemberResult], error) {
	card, e := Canonical(in.Card)
	if e != nil {
		return nil, e
	}
	p, _ := Partition(card)
	m, e := Members.Get(ctx, p)
	var nf *dex.AttributeNotFoundError
	if e != nil && !errors.As(e, &nf) {
		return nil, e
	}
	if m == nil {
		m = map[string]Member{}
	}
	old, found := m[card]
	if old.Version != in.ExpectedVersion {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Member: old, Found: found, Conflict: true}}, nil
	}
	if !found && (in.Name == nil || in.Tier == nil || in.WaiverDate == nil || in.BelayCertified == nil) {
		return nil, errors.New("new members require all fields")
	}
	old.Card = card
	if in.Name != nil {
		old.Name = *in.Name
	}
	if in.Tier != nil {
		old.Tier = *in.Tier
	}
	if in.WaiverDate != nil {
		if _, e := time.Parse("2006-01-02", *in.WaiverDate); e != nil {
			return nil, e
		}
		old.WaiverDate = *in.WaiverDate
	}
	if in.BelayCertified != nil {
		old.BelayCertified = *in.BelayCertified
	}
	old.Version++
	m[card] = old
	if e = Members.Set(ctx, p, m); e != nil {
		return nil, e
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Member: old, Found: true}}, nil
}
func (*GymFlow) GetMember(ctx dex.Context, card string) (*dex.RPCResult[MemberResult], error) {
	c, e := Canonical(card)
	if e != nil {
		return nil, e
	}
	p, _ := Partition(c)
	m, e := Members.Get(ctx, p)
	var nf *dex.AttributeNotFoundError
	if e != nil && !errors.As(e, &nf) {
		return nil, e
	}
	v, ok := m[c]
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Member: v, Found: ok}}, nil
}
func (*GymFlow) CheckIn(ctx dex.Context, in CheckIn) (*dex.RPCResult[dex.None], error) {
	c, e := Canonical(in.Card)
	if e != nil {
		return nil, e
	}
	if _, e = time.Parse(time.RFC3339Nano, in.Time); e != nil {
		return nil, e
	}
	in.Card = c
	in.Sequence = 0
	if e = CheckIns.Publish(ctx, in); e != nil {
		return nil, e
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*GymFlow) Close(ctx dex.Context, _ dex.None) (*dex.RPCResult[dex.None], error) {
	if e := Closures.Publish(ctx, true); e != nil {
		return nil, e
	}
	return &dex.RPCResult[dex.None]{}, nil
}
func (*GymFlow) GetLogState(ctx dex.Context, _ dex.None) (*dex.RPCResult[LogState], error) {
	s, e := State.Get(ctx)
	if e != nil {
		return nil, e
	}
	return &dex.RPCResult[LogState]{Output: s}, nil
}
func ChunkKey(seq uint64) string { return fmt.Sprintf("%020d", (seq-1)/PageSize*PageSize+1) }

// dex:invocation-load attribute-map:checkins_v1
func (*GymFlow) GetPage(ctx dex.Context, token string) (*dex.RPCResult[Page], error) {
	n, e := strconv.ParseUint(token, 10, 64)
	if e != nil || n == 0 {
		return nil, errors.New("invalid page token")
	}
	s, e := State.Get(ctx)
	if e != nil {
		return nil, e
	}
	if n >= s.Next {
		return nil, errors.New("page token beyond log")
	}
	result := Page{Token: token, Entries: []CheckIn{}}
	low := uint64(1)
	if n > PageSize {
		low = n - PageSize + 1
	}
	for seq := n; seq >= low; seq-- {
		key := ChunkKey(seq)
		if key == ChunkKey(s.Next) {
			key = "current"
		}
		ch, e := Chunks.Get(ctx, key)
		if e != nil {
			return nil, e
		}
		i := (seq - 1) % PageSize
		if i >= uint64(len(ch.Entries)) {
			return nil, errors.New("inconsistent log chunk")
		}
		result.Entries = append(result.Entries, ch.Entries[i])
		if seq == 1 {
			break
		}
	}
	if low > 1 {
		result.Next = strconv.FormatUint(low-1, 10)
	}
	return &dex.RPCResult[Page]{Output: result}, nil
}

// dex:group group-id:log group-label:"Gym log"
// dex:explanation text:"Records queued check-ins in bounded log chunks."
type RecordCheckIns struct{ dex.StepDefaults }

func (RecordCheckIns) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{Chunks.Load("current")}}
}
func (RecordCheckIns) WaitFor(_ dex.Context, closing bool) (*dex.Wait, error) {
	if closing {
		return dex.Until(CheckIns.ForOne()), nil
	}
	return dex.AnyOf(CheckIns.ForOne(), Closures.ForOne()), nil
}
func (RecordCheckIns) Execute(ctx dex.Context, closing bool) (*dex.StepDecision, error) {
	entries, e := CheckIns.GetConditionResults(ctx)
	if e != nil {
		return nil, e
	}
	if len(entries) == 0 {
		return dex.GoTo(CloseGym{}, nil), nil
	}
	s, e := State.Get(ctx)
	if e != nil {
		return nil, e
	}
	ch, e := Chunks.Get(ctx, "current")
	if e != nil {
		return nil, e
	}
	entry := entries[0]
	entry.Sequence = s.Next
	ch.Entries = append(ch.Entries, entry)
	s.Next++
	if len(ch.Entries) == int(PageSize) {
		if e = Chunks.Set(ctx, ChunkKey(entry.Sequence), ch); e != nil {
			return nil, e
		}
		ch = Chunk{Entries: []CheckIn{}}
	}
	if e = Chunks.Set(ctx, "current", ch); e != nil {
		return nil, e
	}
	if e = State.Set(ctx, s); e != nil {
		return nil, e
	}
	if closing {
		return dex.GoTo(CloseGym{}, nil), nil
	}
	return dex.GoTo(RecordCheckIns{}, false), nil
}

// dex:group group-id:log group-label:"Gym log"
// dex:explanation text:"Closes the gym after accepted check-ins are recorded."
type CloseGym struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (CloseGym) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.ForceCompleteIfChannelsEmpty("closed", []dex.ChannelDef{CheckIns}, dex.MovementOf(RecordCheckIns{}, true)), nil
}

func (*GymFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
func (*GymFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}
