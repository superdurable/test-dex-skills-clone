// Package gym holds the durable process of one climbing gym: its member
// directory and its check-in log.
package gym

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// LogPageSize is the number of check-ins per page and per log chunk.
	LogPageSize = 100
	// currentChunk is the instance of the only mutable log chunk.
	currentChunk = "current"
	// WaiverDateLayout is the layout of the waiver date.
	WaiverDateLayout = "2006-01-02"
)

// Member is one member record. Card is the normalized card number.
type Member struct {
	Card           string `json:"card"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiverSignedOn"`
	BelayCertified bool   `json:"belayCertified"`
	Revision       int64  `json:"revision"`
}

// CheckInEntry is one line of the check-in log.
type CheckInEntry struct {
	Sequence int64  `json:"sequence"`
	Card     string `json:"card"`
	At       string `json:"at"`
}

// LogChunk holds the 100 entries with sequence [100*i, 100*i+99].
type LogChunk struct {
	Entries []CheckInEntry `json:"entries"`
}

// CheckInEvent is the queued intent published by the RecordCheckIn RPC.
type CheckInEvent struct {
	Card string `json:"card"`
	At   string `json:"at"`
}

// RegisterMemberRequest creates a member.
type RegisterMemberRequest struct {
	Card           string `json:"card"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiverSignedOn"`
	BelayCertified bool   `json:"belayCertified"`
}

// UpdateMemberRequest changes the non-nil fields of a member.
type UpdateMemberRequest struct {
	Card           string  `json:"card"`
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverSignedOn *string `json:"waiverSignedOn,omitempty"`
	BelayCertified *bool   `json:"belayCertified,omitempty"`
}

// Outcome codes of the member RPCs.
const (
	OutcomeOK            = "ok"
	OutcomeAlreadyExists = "already-exists"
	OutcomeNotFound      = "not-found"
	OutcomeInvalid       = "invalid"
)

// MemberResult is the business result of a member RPC.
type MemberResult struct {
	Outcome string `json:"outcome"`
	Reason  string `json:"reason,omitempty"`
	Member  Member `json:"member"`
}

var (
	// Members has one instance per member, keyed by MemberKey(card). Every
	// member is locked and loaded alone, so desks never share a lock unless
	// they touch the same member.
	Members = dex.DefineAttributeMap[Member]("members")
	// CheckInChunks holds the mutable "current" chunk and immutable archived
	// chunks named by the zero-padded first sequence.
	CheckInChunks = dex.DefineAttributeMap[LogChunk]("check-in-chunks")
	// NextCheckInSequence is the number of check-ins logged so far.
	NextCheckInSequence = dex.DefineAttribute[int64]("next-check-in-sequence")
	// CheckIns queues check-ins from the desks for the single log writer.
	CheckIns = dex.DefineChannel[CheckInEvent]("check-ins")
)

// NormalizeCard trims, removes inner spaces and upper-cases a card number.
func NormalizeCard(raw string) (string, error) {
	card := strings.ToUpper(strings.Join(strings.Fields(raw), ""))
	if card == "" {
		return "", errors.New("card number is empty")
	}
	return card, nil
}

// MemberKey is the AttributeMap instance of a card number. QueryEscape never
// emits "/", which map instances forbid, and is injective.
func MemberKey(raw string) (string, error) {
	card, err := NormalizeCard(raw)
	if err != nil {
		return "", err
	}
	return url.QueryEscape(card), nil
}

// ChunkToken names the chunk that starts at sequence start.
func ChunkToken(start int64) string { return fmt.Sprintf("%020d", start) }

// GymFlow is one gym's durable process: opened when the gym joins the chain,
// stopped when it leaves.
type GymFlow struct {
	dex.FlowDefaults
}

// NewGymFlow builds the Flow definition.
func NewGymFlow() *GymFlow { return &GymFlow{} }

func (*GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{dex.DefineStartStep(appendCheckIns{})}
}

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{Members, CheckInChunks, NextCheckInSequence},
		Channels:   []dex.ChannelDef{CheckIns},
	}
}

func (flow *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		// The member RPCs get their member's lock and load per invocation.
		dex.DefineRPC(flow.RegisterMember, nil),
		dex.DefineRPC(flow.UpdateMember, nil),
		dex.DefineRPC(flow.RecordCheckIn, nil),
	}
}

// RegisterMember creates a member; an existing card is rejected.
func (*GymFlow) RegisterMember(ctx dex.Context, request RegisterMemberRequest) (*dex.RPCResult[MemberResult], error) {
	card, err := NormalizeCard(request.Card)
	if err != nil {
		return invalid(err.Error()), nil
	}
	if reason := validateFields(request.Name, request.Tier, request.WaiverSignedOn); reason != "" {
		return invalid(reason), nil
	}
	key, _ := MemberKey(card)
	existing, err := Members.Get(ctx, key)
	var notFound *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Outcome: OutcomeAlreadyExists, Member: existing}}, nil
	}
	if !errors.As(err, &notFound) {
		return nil, err
	}
	member := Member{
		Card: card, Name: strings.TrimSpace(request.Name), Tier: strings.TrimSpace(request.Tier),
		WaiverSignedOn: request.WaiverSignedOn, BelayCertified: request.BelayCertified, Revision: 1,
	}
	if err := Members.Set(ctx, key, member); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Outcome: OutcomeOK, Member: member}}, nil
}

// UpdateMember changes the given fields of an existing member.
func (*GymFlow) UpdateMember(ctx dex.Context, request UpdateMemberRequest) (*dex.RPCResult[MemberResult], error) {
	key, err := MemberKey(request.Card)
	if err != nil {
		return invalid(err.Error()), nil
	}
	member, err := Members.Get(ctx, key)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Outcome: OutcomeNotFound}}, nil
	}
	if err != nil {
		return nil, err
	}
	if request.Name != nil {
		member.Name = strings.TrimSpace(*request.Name)
	}
	if request.Tier != nil {
		member.Tier = strings.TrimSpace(*request.Tier)
	}
	if request.WaiverSignedOn != nil {
		member.WaiverSignedOn = *request.WaiverSignedOn
	}
	if request.BelayCertified != nil {
		member.BelayCertified = *request.BelayCertified
	}
	if reason := validateFields(member.Name, member.Tier, member.WaiverSignedOn); reason != "" {
		return invalid(reason), nil
	}
	member.Revision++
	if err := Members.Set(ctx, key, member); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Outcome: OutcomeOK, Member: member}}, nil
}

// RecordCheckIn only validates and queues; the log writer Step orders entries.
func (*GymFlow) RecordCheckIn(ctx dex.Context, event CheckInEvent) (*dex.RPCResult[dex.None], error) {
	card, err := NormalizeCard(event.Card)
	if err != nil {
		return nil, err
	}
	event.Card = card
	if err := CheckIns.Publish(ctx, event); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func invalid(reason string) *dex.RPCResult[MemberResult] {
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Outcome: OutcomeInvalid, Reason: reason}}
}

func validateFields(name, tier, waiver string) string {
	if strings.TrimSpace(name) == "" {
		return "name is empty"
	}
	if strings.TrimSpace(tier) == "" {
		return "tier is empty"
	}
	if waiver != "" {
		if _, err := time.Parse(WaiverDateLayout, waiver); err != nil {
			return "waiver date must be YYYY-MM-DD"
		}
	}
	return ""
}

// dex:group Check-in log
// dex:explanation text:"Takes queued check-ins in order and appends them to the current log chunk, archiving the chunk when it holds 100 entries."
type appendCheckIns struct {
	dex.StepDefaults
}

func (appendCheckIns) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{CheckInChunks.Load(currentChunk)},
	}
}

// The input is the number of check-ins logged so far. A batch never exceeds
// the room left in the current chunk, so it never crosses a chunk boundary.
func (appendCheckIns) WaitFor(_ dex.Context, nextSequence int64) (*dex.Wait, error) {
	room := LogPageSize - int(nextSequence%LogPageSize)
	return dex.Until(CheckIns.AtLeastAtMost(1, room)), nil
}

func (appendCheckIns) Execute(ctx dex.Context, nextSequence int64) (*dex.StepDecision, error) {
	events, err := CheckIns.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	chunk, err := CheckInChunks.Get(ctx, currentChunk)
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return nil, err
	}
	for _, event := range events {
		chunk.Entries = append(chunk.Entries, CheckInEntry{Sequence: nextSequence, Card: event.Card, At: event.At})
		nextSequence++
	}
	if len(chunk.Entries) >= LogPageSize {
		if err := CheckInChunks.Set(ctx, ChunkToken(chunk.Entries[0].Sequence), chunk); err != nil {
			return nil, err
		}
		if err := CheckInChunks.Delete(ctx, currentChunk); err != nil {
			return nil, err
		}
	} else if err := CheckInChunks.Set(ctx, currentChunk, chunk); err != nil {
		return nil, err
	}
	if err := NextCheckInSequence.Set(ctx, nextSequence); err != nil {
		return nil, err
	}
	return dex.GoTo(appendCheckIns{}, nextSequence), nil
}
