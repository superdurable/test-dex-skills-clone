package gym

import (
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/superdurable/dex/sdk-go/dex"
)

const pageSize = 100
const tailKey = "tail"

var (
	session   = dex.DefineAttribute[string]("gym-session")
	members   = dex.DefineAttributeMap[Member]("members")
	logHead   = dex.DefineAttribute[checkInHead]("check-in-head")
	logChunks = dex.DefineAttributeMap[[]CheckIn]("check-in-chunks")
)

var (
	ErrClosed         = errors.New("gym is closed")
	ErrMemberNotFound = errors.New("member not found")
	ErrMemberExists   = errors.New("member already exists")
	ErrInvalidCursor  = errors.New("invalid check-in page cursor")
)

type Member struct {
	CardNumber     string `json:"card_number"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiver_signed_on"`
	BelayCertified bool   `json:"belay_certified"`
}

// MemberPatch changes only fields with non-nil pointers. The card is immutable.
type MemberPatch struct {
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverSignedOn *string `json:"waiver_signed_on,omitempty"`
	BelayCertified *bool   `json:"belay_certified,omitempty"`
}

type CheckIn struct {
	Sequence   uint64    `json:"sequence"`
	CardNumber string    `json:"card_number"`
	Time       time.Time `json:"time"`
}

type checkInHead struct {
	Count uint64    `json:"count"`
	Last  time.Time `json:"last"`
}

type memberUpdate struct {
	CardNumber string      `json:"card_number"`
	Patch      MemberPatch `json:"patch"`
}

type memberWrite struct {
	Member  Member `json:"member"`
	Problem string `json:"problem,omitempty"`
}

type GymFlow struct {
	dex.FlowDefaults
}

func (*GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(awaitGymDeparture{})}
}

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{session, members, logHead, logChunks},
	}
}

func (flow *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.RegisterMember, nil),
		dex.DefineRPC(flow.UpdateMember, nil),
		dex.DefineRPC(flow.RecordCheckIn, &dex.RPCOptions{
			LockAttributes:            []dex.AttributeLock{dex.LockAttribute(logHead)},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{logChunks.Load(tailKey)},
		}),
	}
}

func (*GymFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*GymFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:gym group-label:"Gym lifecycle"
// dex:explanation text:"Keep the directory and check-in log open until the gym leaves the chain."
type awaitGymDeparture struct {
	dex.StepDefaults
}

func (awaitGymDeparture) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(dex.GracefulCompletionRequested()), nil
}

func (awaitGymDeparture) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	if err := session.Delete(ctx); err != nil {
		return nil, err
	}
	return dex.DeadEnd(), nil
}

func memberKey(canonicalCard string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(canonicalCard))
}

func normalizeCard(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", errors.New("card number must be valid UTF-8")
	}
	card := strings.ToUpper(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, raw))
	if card == "" || len(card) > 64 || strings.ContainsFunc(card, unicode.IsControl) {
		return "", errors.New("card number must have 1 to 64 bytes after normalization and no control characters")
	}
	return card, nil
}

func validateMember(member Member) error {
	if strings.TrimSpace(member.Name) == "" || len(member.Name) > 200 {
		return errors.New("name must be nonblank and at most 200 bytes")
	}
	if strings.TrimSpace(member.Tier) == "" || len(member.Tier) > 64 {
		return errors.New("membership tier must be nonblank and at most 64 bytes")
	}
	if _, err := time.Parse(time.DateOnly, member.WaiverSignedOn); err != nil {
		return errors.New("waiver date must use YYYY-MM-DD")
	}
	return nil
}

func (patch MemberPatch) apply(member *Member) {
	if patch.Name != nil {
		member.Name = *patch.Name
	}
	if patch.Tier != nil {
		member.Tier = *patch.Tier
	}
	if patch.WaiverSignedOn != nil {
		member.WaiverSignedOn = *patch.WaiverSignedOn
	}
	if patch.BelayCertified != nil {
		member.BelayCertified = *patch.BelayCertified
	}
}

func requireOpen(ctx dex.Context) error {
	_, err := session.Get(ctx)
	if isUnset(err) {
		return ErrClosed
	}
	return err
}

func isUnset(err error) bool {
	var missing *dex.AttributeNotFoundError
	return errors.As(err, &missing)
}

func (*GymFlow) RegisterMember(ctx dex.Context, member Member) (*dex.RPCResult[memberWrite], error) {
	if err := requireOpen(ctx); err != nil {
		return nil, err
	}
	card, err := normalizeCard(member.CardNumber)
	if err != nil {
		return nil, err
	}
	member.CardNumber = card
	if err := validateMember(member); err != nil {
		return nil, err
	}
	key := memberKey(card)
	if _, err := members.Get(ctx, key); !isUnset(err) {
		if err != nil {
			return nil, err
		}
		return &dex.RPCResult[memberWrite]{Output: memberWrite{Problem: "exists"}}, nil
	}
	return saveMember(ctx, key, member)
}

func (*GymFlow) UpdateMember(ctx dex.Context, input memberUpdate) (*dex.RPCResult[memberWrite], error) {
	if err := requireOpen(ctx); err != nil {
		return nil, err
	}
	card, err := normalizeCard(input.CardNumber)
	if err != nil {
		return nil, err
	}
	if input.Patch == (MemberPatch{}) {
		return nil, errors.New("member update needs at least one field")
	}
	key := memberKey(card)
	member, err := members.Get(ctx, key)
	if isUnset(err) {
		return &dex.RPCResult[memberWrite]{Output: memberWrite{Problem: "missing"}}, nil
	}
	if err != nil {
		return nil, err
	}
	input.Patch.apply(&member)
	if err := validateMember(member); err != nil {
		return nil, err
	}
	return saveMember(ctx, key, member)
}

func saveMember(ctx dex.Context, key string, member Member) (*dex.RPCResult[memberWrite], error) {
	if err := members.Set(ctx, key, member); err != nil {
		return nil, err
	}
	return &dex.RPCResult[memberWrite]{Output: memberWrite{Member: member}}, nil
}

func chunkIndex(sequence uint64) uint64 { return (sequence - 1) / pageSize }
func chunkKey(index uint64) string      { return "page-" + strconv.FormatUint(index, 10) }

func (*GymFlow) RecordCheckIn(ctx dex.Context, input string) (*dex.RPCResult[CheckIn], error) {
	if err := requireOpen(ctx); err != nil {
		return nil, err
	}
	card, err := normalizeCard(input)
	if err != nil {
		return nil, err
	}
	head, err := logHead.Get(ctx)
	if err != nil {
		return nil, err
	}
	tail, err := logChunks.Get(ctx, tailKey)
	if err != nil && !isUnset(err) {
		return nil, err
	}
	if uint64(len(tail)) != head.Count%pageSize {
		return nil, fmt.Errorf("check-in tail length disagrees with head %d", head.Count)
	}
	now := time.Now().UTC()
	if now.Before(head.Last) {
		now = head.Last
	}
	entry := CheckIn{Sequence: head.Count + 1, CardNumber: card, Time: now}
	tail = append(tail, entry)
	if len(tail) == pageSize {
		if err := logChunks.Set(ctx, chunkKey(chunkIndex(entry.Sequence)), tail); err != nil {
			return nil, err
		}
		if err := logChunks.Delete(ctx, tailKey); err != nil {
			return nil, err
		}
	} else if err := logChunks.Set(ctx, tailKey, tail); err != nil {
		return nil, err
	}
	if err := logHead.Set(ctx, checkInHead{Count: entry.Sequence, Last: entry.Time}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[CheckIn]{Output: entry}, nil
}
