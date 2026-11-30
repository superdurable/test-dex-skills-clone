// Package gym models a climbing gym chain's member directory and check-in log with Dex.
//
// Layout per gym (all Flow IDs derive from the gym ID):
//   - GymFlow            "gym.<id>"                  the gym itself; opened on join, stopped on leave
//   - MemberShardFlow    "gym.<id>.members.<00-15>"  the directory, hash-partitioned by card number;
//     one AttributeMap instance per member, so a lookup or update loads and locks one record
//   - CheckInSegmentFlow "gym.<id>.log.<YYYY-MM>"    the check-in log, one append-only segment per month,
//     so no run grows past the per-run state budget
package gym

import (
	"context"
	"errors"

	"github.com/superdurable/dex/sdk-go/dex"
)

const ShardCount = 16

type Member struct {
	Card          string `json:"card"` // canonical card number
	Name          string `json:"name"`
	Tier          string `json:"tier"`
	WaiverSigned  string `json:"waiverSigned"` // date, YYYY-MM-DD
	BeltCertified bool   `json:"beltCertified"`
}

type MemberUpdate struct {
	Card          string  `json:"card"`
	Name          *string `json:"name,omitempty"`
	Tier          *string `json:"tier,omitempty"`
	WaiverSigned  *string `json:"waiverSigned,omitempty"`
	BeltCertified *bool   `json:"beltCertified,omitempty"`
}

type MemberResult struct {
	Status string `json:"status"` // ok | exists | not-found
}

type CheckIn struct {
	Seq  int64  `json:"seq"`
	Card string `json:"card"`
	At   string `json:"at"` // RFC3339 UTC
}

type CheckInRequest struct {
	Card string `json:"card"`
	At   string `json:"at"`
}

type GymStart struct {
	GymID       string `json:"gymId"`
	JoinedMonth string `json:"joinedMonth"` // YYYY-MM
}

var (
	GymJoinedMonth = dex.DefineAttribute[string]("gym-joined-month")
	Members        = dex.DefineAttributeMap[Member]("members")
	LogCount       = dex.DefineAttribute[int64]("log-count")
	LogEntries     = dex.DefineAttributeMap[CheckIn]("log-entries")
)

// ---- GymFlow ----

type GymFlow struct{ dex.FlowDefaults }

func (*GymFlow) GetSteps() []dex.StepDef { return nil }
func (*GymFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{GymJoinedMonth}}
}

// ---- MemberShardFlow ----

type MemberShardFlow struct{ dex.FlowDefaults }

func (*MemberShardFlow) GetSteps() []dex.StepDef { return nil }
func (*MemberShardFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{Members}}
}
func (f *MemberShardFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.RegisterMember, nil),
		dex.DefineRPC(f.UpdateMember, nil),
	}
}

// Callers lock and load exactly the one member instance (see Client).
func (*MemberShardFlow) RegisterMember(ctx dex.Context, m Member) (*dex.RPCResult[MemberResult], error) {
	key, err := InstanceKey(m.Card)
	if err != nil {
		return nil, err
	}
	_, err = Members.Get(ctx, key)
	var nf *dex.AttributeNotFoundError
	if err == nil {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "exists"}}, nil
	}
	if !errors.As(err, &nf) {
		return nil, err
	}
	m.Card = CanonicalCard(m.Card)
	if err := Members.Set(ctx, key, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "ok"}}, nil
}

func (*MemberShardFlow) UpdateMember(ctx dex.Context, u MemberUpdate) (*dex.RPCResult[MemberResult], error) {
	key, err := InstanceKey(u.Card)
	if err != nil {
		return nil, err
	}
	m, err := Members.Get(ctx, key)
	var nf *dex.AttributeNotFoundError
	if errors.As(err, &nf) {
		return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "not-found"}}, nil
	}
	if err != nil {
		return nil, err
	}
	if u.Name != nil {
		m.Name = *u.Name
	}
	if u.Tier != nil {
		m.Tier = *u.Tier
	}
	if u.WaiverSigned != nil {
		m.WaiverSigned = *u.WaiverSigned
	}
	if u.BeltCertified != nil {
		m.BeltCertified = *u.BeltCertified
	}
	if err := Members.Set(ctx, key, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[MemberResult]{Output: MemberResult{Status: "ok"}}, nil
}

// ---- CheckInSegmentFlow ----

type CheckInSegmentFlow struct{ dex.FlowDefaults }

func (*CheckInSegmentFlow) GetSteps() []dex.StepDef { return nil }
func (*CheckInSegmentFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{LogCount, LogEntries}}
}
func (f *CheckInSegmentFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		// One short locked append: the singleton count lock hands out sequence numbers.
		dex.DefineRPC(f.AppendCheckIn, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(LogCount)},
		}),
	}
}

func (*CheckInSegmentFlow) AppendCheckIn(ctx dex.Context, req CheckInRequest) (*dex.RPCResult[int64], error) {
	n, err := LogCount.Get(ctx)
	var nf *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &nf) {
		return nil, err
	}
	e := CheckIn{Seq: n, Card: CanonicalCard(req.Card), At: req.At}
	if err := LogEntries.Set(ctx, EntryKey(n), e); err != nil {
		return nil, err
	}
	if err := LogCount.Set(ctx, n+1); err != nil {
		return nil, err
	}
	return &dex.RPCResult[int64]{Output: n}, nil
}

var _ = context.Background
