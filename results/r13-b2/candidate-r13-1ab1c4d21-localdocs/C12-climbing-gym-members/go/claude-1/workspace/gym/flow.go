// Package gym holds the Dex process for one climbing gym: its member
// directory and its check-in log live in a single long-lived GymFlow.
package gym

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	// PageSize is the number of check-ins per log page.
	PageSize = 100
	// currentChunk names the only mutable log chunk.
	currentChunk = "current"
)

// Members: one AttributeMap instance per member (keyed by canonical card number),
// so a lookup or update loads and locks exactly one record.
// CheckInChunks: append-only log in immutable chunks of PageSize entries plus
// the mutable "current" chunk. NextCheckInSeq is the log's write lock and counter.
var (
	Members        = dex.DefineAttributeMap[Member]("members")
	CheckInChunks  = dex.DefineAttributeMap[CheckInChunk]("checkin-chunks")
	NextCheckInSeq = dex.DefineAttribute[int64]("next-checkin-seq")
)

type Member struct {
	CardNumber     string `json:"cardNumber"` // canonical form
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSigned   string `json:"waiverSigned"` // YYYY-MM-DD
	BelayCertified bool   `json:"belayCertified"`
}

// MemberPatch updates only the fields that are set.
type MemberPatch struct {
	CardNumber     string  `json:"cardNumber"`
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverSigned   *string `json:"waiverSigned,omitempty"`
	BelayCertified *bool   `json:"belayCertified,omitempty"`
}

type CheckIn struct {
	Seq        int64     `json:"seq"`
	CardNumber string    `json:"cardNumber"`
	At         time.Time `json:"at"`
}

type CheckInChunk struct {
	Entries []CheckIn `json:"entries"`
}

type CheckInRequest struct {
	CardNumber string    `json:"cardNumber"`
	At         time.Time `json:"at"`
}

type MemberResult struct {
	Status string `json:"status"` // created, exists, updated, found, not_found, invalid
	Detail string `json:"detail,omitempty"`
	Member Member `json:"member"`
}

type PageRequest struct {
	// Before is an exclusive sequence cursor; 0 means "from the newest" and is
	// resolved by the controller to the current log size, so the page is fixed.
	Before int64 `json:"before"`
}

type Page struct {
	Entries []CheckIn `json:"entries"` // newest first
	Before  int64     `json:"before"`  // the cursor this page was read with
	// NextBefore is the cursor for the next older page; 0 when there is none.
	NextBefore int64 `json:"nextBefore"`
}

// CanonicalCard maps any typing of a card number to one key: no whitespace, upper case.
func CanonicalCard(raw string) (string, error) {
	c := strings.ToUpper(strings.Join(strings.Fields(raw), ""))
	if c == "" {
		return "", errors.New("empty card number")
	}
	return c, nil
}

// memberInstance makes the canonical card a valid map instance name (no "/").
func memberInstance(card string) string {
	card = strings.ReplaceAll(card, "%", "%25")
	return strings.ReplaceAll(card, "/", "%2F")
}

func MemberInstance(card string) string { return memberInstance(card) }

func chunkName(idx int64) string { return fmt.Sprintf("chunk-%012d", idx) }

// ChunkLoads lists the instances a page read at cursor `before` needs.
func ChunkLoads(before int64) []dex.AttributeMapLoad {
	loads := []dex.AttributeMapLoad{CheckInChunks.Load(currentChunk)}
	if before <= 0 {
		return loads
	}
	start := before - PageSize
	if start < 0 {
		start = 0
	}
	for i := start / PageSize; i <= (before-1)/PageSize; i++ {
		loads = append(loads, CheckInChunks.Load(chunkName(i)))
	}
	return loads
}

// GymFlow is the directory and log of one gym. Flow ID = gym ID.
type GymFlow struct {
	dex.FlowDefaults
}

func NewGymFlow() *GymFlow { return &GymFlow{} }

func (*GymFlow) GetSteps() []dex.StepDef { return nil }

func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{Members, CheckInChunks, NextCheckInSeq},
	}
}

func (flow *GymFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		// Per-member locks/loads are added per call (RPCInvokeOptions).
		// Registering with a transactional option makes request IDs replay safely.
		dex.DefineRPC(flow.RegisterMember, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(flow.UpdateMember, &dex.RPCOptions{IsTransactional: true}),
		dex.DefineRPC(flow.GetMember, nil),
		dex.DefineRPC(flow.RecordCheckIn, &dex.RPCOptions{
			LockAttributes:            []dex.AttributeLock{dex.LockAttribute(NextCheckInSeq)},
			LoadAttributeMapInstances: []dex.AttributeMapLoad{CheckInChunks.Load(currentChunk)},
		}),
		dex.DefineRPC(flow.GetCheckInPage, nil),
	}
}

func isNotFound(err error) bool {
	var nf *dex.AttributeNotFoundError
	return errors.As(err, &nf)
}

func validMember(m Member) string {
	if strings.TrimSpace(m.Name) == "" {
		return "name is required"
	}
	if m.WaiverSigned != "" {
		if _, err := time.Parse("2006-01-02", m.WaiverSigned); err != nil {
			return "waiverSigned must be YYYY-MM-DD"
		}
	}
	return ""
}

// RegisterMember creates a member; an existing card is never overwritten.
// Invoke with lock+load of the member's instance.
func (*GymFlow) RegisterMember(ctx dex.Context, m Member) (*dex.RPCResult[MemberResult], error) {
	card, err := CanonicalCard(m.CardNumber)
	if err != nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "invalid", Detail: err.Error()}}, nil
	}
	m.CardNumber = card
	if d := validMember(m); d != "" {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "invalid", Detail: d}}, nil
	}
	inst := memberInstance(card)
	existing, err := Members.Get(ctx, inst)
	if err == nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "exists", Member: existing}}, nil
	}
	if !isNotFound(err) {
		return nil, err
	}
	if err := Members.Set(ctx, inst, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "created", Member: m}}, nil
}

// UpdateMember applies a partial update under the member's lock, so two
// concurrent updates never overwrite each other (the second gets a lock conflict).
func (*GymFlow) UpdateMember(ctx dex.Context, p MemberPatch) (*dex.RPCResult[MemberResult], error) {
	card, err := CanonicalCard(p.CardNumber)
	if err != nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "invalid", Detail: err.Error()}}, nil
	}
	inst := memberInstance(card)
	m, err := Members.Get(ctx, inst)
	if isNotFound(err) {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "not_found"}}, nil
	}
	if err != nil {
		return nil, err
	}
	if p.Name != nil {
		m.Name = *p.Name
	}
	if p.Tier != nil {
		m.Tier = *p.Tier
	}
	if p.WaiverSigned != nil {
		m.WaiverSigned = *p.WaiverSigned
	}
	if p.BelayCertified != nil {
		m.BelayCertified = *p.BelayCertified
	}
	if d := validMember(m); d != "" {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "invalid", Detail: d}}, nil
	}
	if err := Members.Set(ctx, inst, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "updated", Member: m}}, nil
}

// GetMember is read-only; invoke with a load of the member's instance only.
func (*GymFlow) GetMember(ctx dex.Context, cardNumber string) (*dex.RPCResult[MemberResult], error) {
	card, err := CanonicalCard(cardNumber)
	if err != nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "invalid", Detail: err.Error()}}, nil
	}
	m, err := Members.Get(ctx, memberInstance(card))
	if isNotFound(err) {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "not_found"}}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "found", Member: m}}, nil
}

// RecordCheckIn appends to the log under the log lock; returns the entry's sequence.
func (*GymFlow) RecordCheckIn(ctx dex.Context, req CheckInRequest) (*dex.RPCResult[CheckIn], error) {
	card, err := CanonicalCard(req.CardNumber)
	if err != nil {
		return nil, err
	}
	next, err := NextCheckInSeq.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	cur, err := CheckInChunks.Get(ctx, currentChunk)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	entry := CheckIn{Seq: next, CardNumber: card, At: req.At.UTC()}
	cur.Entries = append(cur.Entries, entry)
	if len(cur.Entries) >= PageSize {
		// Archive the full chunk (immutable from now on) and start a new current.
		if err := CheckInChunks.Set(ctx, chunkName(next/PageSize), cur); err != nil {
			return nil, err
		}
		if err := CheckInChunks.Delete(ctx, currentChunk); err != nil {
			return nil, err
		}
	} else if err := CheckInChunks.Set(ctx, currentChunk, cur); err != nil {
		return nil, err
	}
	if err := NextCheckInSeq.Set(ctx, next+1); err != nil {
		return nil, err
	}
	return &dex.RPCResult[CheckIn]{Output: entry}, nil
}

// GetCheckInPage returns up to PageSize entries with Seq < Before, newest first.
// Invoke with ChunkLoads(before).
func (*GymFlow) GetCheckInPage(ctx dex.Context, req PageRequest) (*dex.RPCResult[Page], error) {
	next, err := NextCheckInSeq.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	before := req.Before
	if before <= 0 || before > next {
		before = next
	}
	start := before - PageSize
	if start < 0 {
		start = 0
	}
	page := Page{Before: before, Entries: []CheckIn{}}
	for seq := before - 1; seq >= start; seq-- {
		idx := seq / PageSize
		name := chunkName(idx)
		if idx == next/PageSize {
			name = currentChunk
		}
		chunk, err := CheckInChunks.Get(ctx, name)
		if err != nil {
			return nil, fmt.Errorf("log chunk %s: %w", name, err)
		}
		page.Entries = append(page.Entries, chunk.Entries[seq%PageSize])
	}
	if start > 0 {
		page.NextBefore = start
	}
	return &dex.RPCResult[Page]{Output: page}, nil
}
