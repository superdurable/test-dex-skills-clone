// Package climbinggym keeps one long-lived run per gym with its member directory and check-in log.
package climbinggym

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// MemberPartitionCount is persisted layout: changing it or the hash moves members to other partitions.
	MemberPartitionCount = uint32(1000)
	fnvOffsetBasis32     = uint32(2166136261)
	fnvPrime32           = uint32(16777619)

	CurrentCheckInChunk = "current"
	// CheckInChunkSize makes one chunk one page of the log.
	CheckInChunkSize = 100
)

// GymMember is one member record of a gym's directory.
type GymMember struct {
	CardNumber     string `json:"cardNumber"`
	FullName       string `json:"fullName"`
	MembershipTier string `json:"membershipTier"`
	// WaiverSignedDate is an ISO date, such as "2026-03-14".
	WaiverSignedDate string `json:"waiverSignedDate"`
	BelayCertified   bool   `json:"belayCertified"`
}

// GymMemberChange holds the fields a front desk changes; nil fields keep their stored value.
type GymMemberChange struct {
	CardNumber       string  `json:"cardNumber"`
	FullName         *string `json:"fullName,omitempty"`
	MembershipTier   *string `json:"membershipTier,omitempty"`
	WaiverSignedDate *string `json:"waiverSignedDate,omitempty"`
	BelayCertified   *bool   `json:"belayCertified,omitempty"`
}

// MemberPartition is one AttributeMap instance: canonical card number -> member.
type MemberPartition struct {
	MembersByCardNumber map[string]GymMember `json:"membersByCardNumber"`
}

// CheckIn is one entry of the gym's log.
type CheckIn struct {
	Sequence   uint64 `json:"sequence"`
	CardNumber string `json:"cardNumber"`
	// CheckedInAtMillis is the front desk's check-in time in epoch milliseconds.
	CheckedInAtMillis int64 `json:"checkedInAtMillis"`
}

// CheckInInput is what a front desk sends for one check-in.
type CheckInInput struct {
	CardNumber        string `json:"cardNumber"`
	CheckedInAtMillis int64  `json:"checkedInAtMillis"`
}

// CheckInChunk is one AttributeMap instance of the log.
type CheckInChunk struct {
	CheckIns []CheckIn `json:"checkIns"`
}

// CheckInLogState is the log's small state Attribute.
type CheckInLogState struct {
	NextSequence             uint64 `json:"nextSequence"`
	NewestArchivedChunkToken string `json:"newestArchivedChunkToken,omitempty"`
}

// CheckInPageRequest names one page; "" is the newest page.
type CheckInPageRequest struct {
	PageToken string `json:"pageToken"`
}

// CheckInPage is one page of the log, newest first.
type CheckInPage struct {
	PageToken string    `json:"pageToken"`
	CheckIns  []CheckIn `json:"checkIns"`
	// OlderPageToken is the next older page, or "" at the oldest page.
	OlderPageToken string `json:"olderPageToken,omitempty"`
}

var (
	MembersByCardPartition = dex.DefineAttributeMap[MemberPartition]("members_by_card_partition")
	CheckInLog             = dex.DefineAttribute[CheckInLogState]("check_in_log_state")
	CheckInChunks          = dex.DefineAttributeMap[CheckInChunk]("check_in_chunks")
)

// ClimbingGymFlow is one gym's record set; it has no Steps and lives until the gym leaves.
type ClimbingGymFlow struct {
	dex.FlowDefaults
}

// NewClimbingGymFlow returns the gym Flow.
func NewClimbingGymFlow() *ClimbingGymFlow {
	return &ClimbingGymFlow{}
}

func (*ClimbingGymFlow) GetSteps() []dex.StepDef {
	return nil
}

func (flow *ClimbingGymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.UpsertMember, nil),
		dex.DefineRPC(flow.UpdateMember, nil),
		dex.DefineRPC(flow.GetMemberByCard, nil),
		dex.DefineRPC(flow.RecordCheckIn, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{
				dex.LockAttribute(CheckInLog),
				dex.LockAttributeMap(CheckInChunks, CurrentCheckInChunk),
			},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{
				CheckInChunks.Load(CurrentCheckInChunk),
			},
		}),
		dex.DefineRPC(flow.GetCheckInPage, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ClimbingGymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{MembersByCardPartition, CheckInLog, CheckInChunks},
	}
}

// GetDexSummary shows no fields; members and check-ins are read through their RPCs.
func (*ClimbingGymFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows no fields; members and check-ins are read through their RPCs.
func (*ClimbingGymFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// UpsertMember registers a member or replaces the record; the caller locks and loads the partition.
func (*ClimbingGymFlow) UpsertMember(ctx dex.Context, member GymMember) (*dex.RPCResult[GymMember], error) {
	canonical, partitionName, err := CardPartition(member.CardNumber)
	if err != nil {
		return nil, err
	}
	member.CardNumber = canonical
	partition, err := loadMemberPartition(ctx, partitionName)
	if err != nil {
		return nil, err
	}
	partition.MembersByCardNumber[canonical] = member
	if err := MembersByCardPartition.Set(ctx, partitionName, partition); err != nil {
		return nil, err
	}
	return &dex.RPCResult[GymMember]{Output: member}, nil
}

// UpdateMember applies only the changed fields; the caller locks and loads the partition.
func (*ClimbingGymFlow) UpdateMember(ctx dex.Context, change GymMemberChange) (*dex.RPCResult[GymMember], error) {
	canonical, partitionName, err := CardPartition(change.CardNumber)
	if err != nil {
		return nil, err
	}
	partition, err := loadMemberPartition(ctx, partitionName)
	if err != nil {
		return nil, err
	}
	member, found := partition.MembersByCardNumber[canonical]
	if !found {
		return nil, fmt.Errorf("member %q not found", canonical)
	}
	if change.FullName != nil {
		member.FullName = *change.FullName
	}
	if change.MembershipTier != nil {
		member.MembershipTier = *change.MembershipTier
	}
	if change.WaiverSignedDate != nil {
		member.WaiverSignedDate = *change.WaiverSignedDate
	}
	if change.BelayCertified != nil {
		member.BelayCertified = *change.BelayCertified
	}
	partition.MembersByCardNumber[canonical] = member
	if err := MembersByCardPartition.Set(ctx, partitionName, partition); err != nil {
		return nil, err
	}
	return &dex.RPCResult[GymMember]{Output: member}, nil
}

// GetMemberByCard reads one member; the caller loads only the card's partition.
func (*ClimbingGymFlow) GetMemberByCard(ctx dex.Context, cardNumber string) (*dex.RPCResult[GymMember], error) {
	canonical, partitionName, err := CardPartition(cardNumber)
	if err != nil {
		return nil, err
	}
	partition, err := MembersByCardPartition.Get(ctx, partitionName)
	if err != nil {
		return nil, fmt.Errorf("member %q not found: %w", canonical, err)
	}
	member, found := partition.MembersByCardNumber[canonical]
	if !found {
		return nil, fmt.Errorf("member %q not found", canonical)
	}
	return &dex.RPCResult[GymMember]{Output: member}, nil
}

// RecordCheckIn appends one check-in and archives the current chunk when it is full, in one commit.
func (*ClimbingGymFlow) RecordCheckIn(ctx dex.Context, input CheckInInput) (*dex.RPCResult[CheckIn], error) {
	cardNumber, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return nil, err
	}
	state, err := CheckInLog.Get(ctx)
	if err != nil {
		return nil, err
	}
	currentChunk, err := CheckInChunks.Get(ctx, CurrentCheckInChunk)
	if err != nil {
		return nil, err
	}
	checkIn := CheckIn{
		Sequence:          state.NextSequence,
		CardNumber:        cardNumber,
		CheckedInAtMillis: input.CheckedInAtMillis,
	}
	if len(currentChunk.CheckIns) == CheckInChunkSize {
		archiveToken := ArchivedChunkToken(currentChunk.CheckIns[0].Sequence)
		if err := CheckInChunks.Set(ctx, archiveToken, currentChunk); err != nil {
			return nil, err
		}
		state.NewestArchivedChunkToken = archiveToken
		currentChunk = CheckInChunk{CheckIns: []CheckIn{checkIn}}
	} else {
		currentChunk.CheckIns = append(currentChunk.CheckIns, checkIn)
	}
	state.NextSequence++
	if err := CheckInChunks.Set(ctx, CurrentCheckInChunk, currentChunk); err != nil {
		return nil, err
	}
	if err := CheckInLog.Set(ctx, state); err != nil {
		return nil, err
	}
	return &dex.RPCResult[CheckIn]{Output: checkIn}, nil
}

// GetCheckInPage returns one page, newest first; the caller loads only the chunk the token names.
func (*ClimbingGymFlow) GetCheckInPage(ctx dex.Context, input CheckInPageRequest) (*dex.RPCResult[CheckInPage], error) {
	pageToken, err := ValidateCheckInPageToken(input.PageToken)
	if err != nil {
		return nil, err
	}
	chunk, err := CheckInChunks.Get(ctx, pageToken)
	if err != nil {
		return nil, fmt.Errorf("check-in page %q not found: %w", pageToken, err)
	}
	page := CheckInPage{PageToken: pageToken, CheckIns: make([]CheckIn, 0, len(chunk.CheckIns))}
	for index := len(chunk.CheckIns) - 1; index >= 0; index-- {
		page.CheckIns = append(page.CheckIns, chunk.CheckIns[index])
	}
	if len(chunk.CheckIns) == 0 {
		return &dex.RPCResult[CheckInPage]{Output: page}, nil
	}
	if pageToken == CurrentCheckInChunk {
		state, err := CheckInLog.Get(ctx)
		if err != nil {
			return nil, err
		}
		page.OlderPageToken = state.NewestArchivedChunkToken
	} else {
		firstSequence, err := strconv.ParseUint(pageToken, 10, 64)
		if err != nil {
			return nil, err
		}
		if firstSequence > 1 {
			page.OlderPageToken = ArchivedChunkToken(firstSequence - CheckInChunkSize)
		}
	}
	return &dex.RPCResult[CheckInPage]{Output: page}, nil
}

// loadMemberPartition reads a loaded partition, or returns an empty one when it was never written.
func loadMemberPartition(ctx dex.Context, partitionName string) (MemberPartition, error) {
	partition, err := MembersByCardPartition.Get(ctx, partitionName)
	if err != nil {
		var notFound *dex.AttributeNotFoundError
		if !errors.As(err, &notFound) {
			return MemberPartition{}, err
		}
	}
	if partition.MembersByCardNumber == nil {
		partition.MembersByCardNumber = map[string]GymMember{}
	}
	return partition, nil
}

// CardPartition returns the canonical card number and its partition; the controller and every RPC use it.
func CardPartition(cardNumber string) (string, string, error) {
	canonical, err := CanonicalCardNumber(cardNumber)
	if err != nil {
		return "", "", err
	}
	hash := FNV1a32([]byte(canonical))
	return canonical, fmt.Sprintf("partition-%03d", hash%MemberPartitionCount), nil
}

// CanonicalCardNumber removes ASCII whitespace and upper-cases ASCII letters: " abc-12345" -> "ABC-12345".
func CanonicalCardNumber(cardNumber string) (string, error) {
	canonical := make([]byte, 0, len(cardNumber))
	for _, value := range []byte(cardNumber) {
		if value > 0x7f {
			return "", fmt.Errorf("cardNumber must contain only ASCII characters")
		}
		if value == ' ' || (value >= '\t' && value <= '\r') {
			continue
		}
		if value >= 'a' && value <= 'z' {
			value -= 'a' - 'A'
		}
		canonical = append(canonical, value)
	}
	if len(canonical) == 0 {
		return "", fmt.Errorf("cardNumber is required")
	}
	return string(canonical), nil
}

// FNV1a32 is the 32-bit FNV-1a hash.
func FNV1a32(value []byte) uint32 {
	hash := fnvOffsetBasis32
	for _, octet := range value {
		hash ^= uint32(octet)
		hash *= fnvPrime32
	}
	return hash
}

// ValidateCheckInPageToken maps "" to "current" and rejects a token that is not a chunk boundary.
func ValidateCheckInPageToken(pageToken string) (string, error) {
	if pageToken == "" || pageToken == CurrentCheckInChunk {
		return CurrentCheckInChunk, nil
	}
	if len(pageToken) != 20 || strings.Trim(pageToken, "0123456789") != "" {
		return "", fmt.Errorf("invalid page token %q", pageToken)
	}
	firstSequence, err := strconv.ParseUint(pageToken, 10, 64)
	if err != nil || firstSequence == 0 || (firstSequence-1)%CheckInChunkSize != 0 {
		return "", fmt.Errorf("invalid page token %q", pageToken)
	}
	return pageToken, nil
}

// ArchivedChunkToken is the zero-padded first sequence of an archived chunk.
func ArchivedChunkToken(firstSequence uint64) string {
	return fmt.Sprintf("%020d", firstSequence)
}

var (
	_ dex.Flow                                 = (*ClimbingGymFlow)(nil)
	_ dex.RPC[GymMember, GymMember]            = (*ClimbingGymFlow)(nil).UpsertMember
	_ dex.RPC[GymMemberChange, GymMember]      = (*ClimbingGymFlow)(nil).UpdateMember
	_ dex.RPC[string, GymMember]               = (*ClimbingGymFlow)(nil).GetMemberByCard
	_ dex.RPC[CheckInInput, CheckIn]           = (*ClimbingGymFlow)(nil).RecordCheckIn
	_ dex.RPC[CheckInPageRequest, CheckInPage] = (*ClimbingGymFlow)(nil).GetCheckInPage
)
