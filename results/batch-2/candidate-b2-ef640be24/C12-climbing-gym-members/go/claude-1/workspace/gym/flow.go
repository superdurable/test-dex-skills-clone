// Package gym holds the durable model of one climbing gym: its member
// directory and its check-in log. One GymFlow run is one gym; the run is opened
// when the gym joins the chain and closed when it leaves.
package gym

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// CheckInChunkSize is the number of log entries per chunk and per page.
	// Persisted layout: do not change it for a gym that already holds entries.
	CheckInChunkSize = 100
	currentChunkKey  = "current"
	dateLayout       = "2006-01-02"
)

// Member is one directory record.
type Member struct {
	CardNumber     string `json:"cardNumber"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiverSignedOn"` // YYYY-MM-DD
	BeltCertified  bool   `json:"beltCertified"`
}

// CheckIn is one log entry. Sequence is the position in the gym's log.
type CheckIn struct {
	Sequence   int64     `json:"sequence"`
	CardNumber string    `json:"cardNumber"`
	At         time.Time `json:"at"`
}

// CheckInChunk is a bounded slice of the log. The "current" chunk is the only
// mutable one; a full chunk is archived under its zero-padded first sequence.
type CheckInChunk struct {
	Entries []CheckIn `json:"entries"`
}

// CheckInRequest is queued by the RecordCheckIn RPC and consumed by the log writer.
type CheckInRequest struct {
	CardNumber string    `json:"cardNumber"`
	At         time.Time `json:"at"`
}

type GymOpening struct {
	Name string `json:"name"`
}

type RegisterMemberInput struct {
	CardNumber     string `json:"cardNumber"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiverSignedOn"`
	BeltCertified  bool   `json:"beltCertified"`
}

// RegisterMemberResult.Registered is false when the card number is already taken.
type RegisterMemberResult struct {
	Registered bool   `json:"registered"`
	Member     Member `json:"member"`
}

// UpdateMemberInput changes only the fields that are set.
type UpdateMemberInput struct {
	CardNumber     string  `json:"cardNumber"`
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverSignedOn *string `json:"waiverSignedOn,omitempty"`
	BeltCertified  *bool   `json:"beltCertified,omitempty"`
}

// UpdateMemberResult.Found is false when no member has the card number.
type UpdateMemberResult struct {
	Found  bool   `json:"found"`
	Member Member `json:"member"`
}

// RecordCheckInResult.Accepted is false when the request was rejected.
type RecordCheckInResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

var (
	// GymName is the display name of the gym.
	// dex:indexed-attribute attribute-key:gym-name index-key:keyword1 index-type:keyword value-type:string description:"Gym name"
	GymName = dex.DefineAttribute[string]("gym-name",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))

	// CheckInCount is the next log sequence, which equals the entries logged so far.
	// Only the log writer Step changes it.
	CheckInCount = dex.DefineAttribute[int64]("check-in-count")

	// Members holds one instance per canonical card number, so a lookup or an
	// update loads and locks exactly one record and different members never conflict.
	Members = dex.DefineAttributeMap[Member]("members")

	// CheckInChunks is the sequentially chunked check-in log.
	CheckInChunks = dex.DefineAttributeMap[CheckInChunk]("check-in-chunks")

	CheckIns    = dex.DefineChannel[CheckInRequest]("check-ins")
	GymClosures = dex.DefineChannel[string]("gym-closures")
)

var (
	ErrInvalidCardNumber = errors.New("card number is empty or contains '/'")
	ErrInvalidMember     = errors.New("member fields are invalid")
)

// CanonicalCardNumber maps every typed spelling of a card number to one key:
// all whitespace removed, upper case.
func CanonicalCardNumber(raw string) (string, error) {
	canonical := strings.ToUpper(strings.Join(strings.Fields(raw), ""))
	if canonical == "" || strings.Contains(canonical, "/") {
		return "", ErrInvalidCardNumber
	}
	return canonical, nil
}

// ArchiveChunkKey is the instance key of the archived chunk that starts at base.
func ArchiveChunkKey(base int64) string { return fmt.Sprintf("%012d", base) }

// GymFlow is one gym.
type GymFlow struct {
	dex.FlowDefaults
}

func NewGymFlow() *GymFlow { return &GymFlow{} }

func (*GymFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(openGym{}),
		dex.DefineStep(writeCheckIns{}),
	}
}

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{GymName, CheckInCount, Members, CheckInChunks},
		Channels:   []dex.ChannelDef{CheckIns, GymClosures},
	}
}

func (flow *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		// Member RPCs lock and load the one member instance the caller names
		// through RPCInvokeOptions.
		dex.DefineRPC(flow.RegisterMember, nil),
		dex.DefineRPC(flow.UpdateMember, nil),
		dex.DefineRPC(flow.RecordCheckIn, nil),
		dex.DefineRPC(flow.CloseGym, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// dex:field attribute-key:gym-name value-type:string editable:false description:"Gym name" ui-slot:title
// dex:field attribute-key:check-in-count value-type:int64 editable:false description:"Check-ins logged"
func (*GymFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	name, err := optionalString(GymName.Get(ctx))
	if err != nil {
		return nil, err
	}
	count, err := optionalInt(CheckInCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"gym-name": name, "check-in-count": count}}, nil
}

func (*GymFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func optionalString(value string, err error) (string, error) {
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return "", err
	}
	return value, nil
}

func optionalInt(value int64, err error) (int64, error) {
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return 0, err
	}
	return value, nil
}

// RegisterMember adds a member. The caller locks and loads Members[canonical card]
// (see Service.RegisterMember). A taken card number is a business outcome, not an error.
func (*GymFlow) RegisterMember(ctx dex.Context, input RegisterMemberInput) (*dex.RPCResult[RegisterMemberResult], error) {
	card, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(input.Name) == "" || strings.TrimSpace(input.Tier) == "" {
		return nil, ErrInvalidMember
	}
	if _, err := time.Parse(dateLayout, input.WaiverSignedOn); err != nil {
		return nil, fmt.Errorf("%w: waiver date must be YYYY-MM-DD", ErrInvalidMember)
	}
	existing, err := Members.Get(ctx, card)
	var notFound *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[RegisterMemberResult]{Output: RegisterMemberResult{Registered: false, Member: existing}}, nil
	}
	if !errors.As(err, &notFound) {
		return nil, err
	}
	member := Member{CardNumber: card, Name: strings.TrimSpace(input.Name), Tier: strings.TrimSpace(input.Tier),
		WaiverSignedOn: input.WaiverSignedOn, BeltCertified: input.BeltCertified}
	if err := Members.Set(ctx, card, member); err != nil {
		return nil, err
	}
	return &dex.RPCResult[RegisterMemberResult]{Output: RegisterMemberResult{Registered: true, Member: member}}, nil
}

// UpdateMember changes the set fields of one member, under the member's lock.
func (*GymFlow) UpdateMember(ctx dex.Context, input UpdateMemberInput) (*dex.RPCResult[UpdateMemberResult], error) {
	card, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return nil, err
	}
	member, err := Members.Get(ctx, card)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[UpdateMemberResult]{Output: UpdateMemberResult{Found: false}}, nil
	}
	if err != nil {
		return nil, err
	}
	if input.Name != nil {
		if strings.TrimSpace(*input.Name) == "" {
			return nil, ErrInvalidMember
		}
		member.Name = strings.TrimSpace(*input.Name)
	}
	if input.Tier != nil {
		if strings.TrimSpace(*input.Tier) == "" {
			return nil, ErrInvalidMember
		}
		member.Tier = strings.TrimSpace(*input.Tier)
	}
	if input.WaiverSignedOn != nil {
		if _, err := time.Parse(dateLayout, *input.WaiverSignedOn); err != nil {
			return nil, fmt.Errorf("%w: waiver date must be YYYY-MM-DD", ErrInvalidMember)
		}
		member.WaiverSignedOn = *input.WaiverSignedOn
	}
	if input.BeltCertified != nil {
		member.BeltCertified = *input.BeltCertified
	}
	if err := Members.Set(ctx, card, member); err != nil {
		return nil, err
	}
	return &dex.RPCResult[UpdateMemberResult]{Output: UpdateMemberResult{Found: true, Member: member}}, nil
}

// RecordCheckIn only validates and queues; the log writer Step appends.
func (*GymFlow) RecordCheckIn(ctx dex.Context, input CheckInRequest) (*dex.RPCResult[RecordCheckInResult], error) {
	card, err := CanonicalCardNumber(input.CardNumber)
	if err != nil {
		return &dex.RPCResult[RecordCheckInResult]{Output: RecordCheckInResult{Reason: err.Error()}}, nil
	}
	if input.At.IsZero() {
		return &dex.RPCResult[RecordCheckInResult]{Output: RecordCheckInResult{Reason: "check-in time is required"}}, nil
	}
	if err := CheckIns.Publish(ctx, CheckInRequest{CardNumber: card, At: input.At}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[RecordCheckInResult]{Output: RecordCheckInResult{Accepted: true}}, nil
}

// CloseGym ends the gym's run, and with it the directory and the log.
func (*GymFlow) CloseGym(ctx dex.Context, reason string) (*dex.RPCResult[dex.None], error) {
	if err := GymClosures.Publish(ctx, reason); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// dex:group group-id:gym group-label:"Gym"
// dex:explanation text:"Record the gym's name when it joins the chain and start the check-in log writer."
type openGym struct {
	dex.StepDefaultsNoWaitFor[GymOpening]
}

func (openGym) Execute(ctx dex.Context, opening GymOpening) (*dex.StepDecision, error) {
	if err := GymName.Set(ctx, opening.Name); err != nil {
		return nil, err
	}
	if err := CheckInCount.Set(ctx, 0); err != nil {
		return nil, err
	}
	return dex.GoTo(writeCheckIns{}, nil), nil
}

// dex:group group-id:gym group-label:"Gym"
// dex:explanation text:"Append queued check-ins to the newest log chunk, archive full chunks, and loop until the gym leaves."
type writeCheckIns struct {
	dex.StepDefaults
}

func (writeCheckIns) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{CheckInChunks.Load(currentChunkKey)},
	}
}

func (writeCheckIns) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	// Queued check-ins win over a closure, so a batch is logged before the gym closes.
	return dex.AnyOf(CheckIns.AtLeast(1), GymClosures.ForOne()), nil
}

func (writeCheckIns) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	batch, err := CheckIns.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(batch) == 0 {
		return dex.GracefulComplete("gym closed"), nil
	}
	next, err := optionalInt(CheckInCount.Get(ctx))
	if err != nil {
		return nil, err
	}
	current, err := CheckInChunks.Get(ctx, currentChunkKey)
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return nil, err
	}
	for _, request := range batch {
		current.Entries = append(current.Entries, CheckIn{Sequence: next, CardNumber: request.CardNumber, At: request.At})
		next++
		if len(current.Entries) == CheckInChunkSize {
			if err := CheckInChunks.Set(ctx, ArchiveChunkKey(current.Entries[0].Sequence), current); err != nil {
				return nil, err
			}
			current = CheckInChunk{}
		}
	}
	if err := CheckInChunks.Set(ctx, currentChunkKey, current); err != nil {
		return nil, err
	}
	if err := CheckInCount.Set(ctx, next); err != nil {
		return nil, err
	}
	return dex.GoTo(writeCheckIns{}, nil), nil
}
