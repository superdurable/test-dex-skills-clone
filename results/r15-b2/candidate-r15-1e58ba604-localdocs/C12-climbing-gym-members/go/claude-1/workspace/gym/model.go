// Package gym implements the climbing-gym member directory and check-in log on Dex.
//
// Layout (all per gym, closed together when the gym leaves the chain):
//   - GymFlow "gym-<id>": owner. Starts the directory shards, owns the check-in
//     log head, hands full log segments to LogSegmentFlow, closes everything.
//   - MemberDirectoryFlow "gym-<id>.dir.NN": one of 16 shards of the member
//     directory. One AttributeMap instance per member (key = normalized card).
//   - LogSegmentFlow "gym-<id>.log.NNNNNN": immutable archive of 5,000 check-ins.
package gym

import (
	"errors"
	"fmt"
	"hash/fnv"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	DirectoryShards = 16  // persisted layout: changing it moves members
	PageSize        = 100 // check-ins per page
	chunkSize       = 100 // check-ins per log chunk
	chunksPerSeg    = 50  // chunks per archived segment (5,000 check-ins)
)

var (
	ErrInvalidGymID    = errors.New("invalid gym id")
	ErrInvalidCard     = errors.New("invalid card number")
	ErrGymNotFound     = errors.New("gym not found")
	ErrGymClosed       = errors.New("gym has left the chain")
	ErrMemberNotFound  = errors.New("member not found")
	ErrMemberExists    = errors.New("member already registered")
	ErrBusy            = errors.New("member is being updated by another desk; try again")
	ErrBusyLog         = errors.New("check-in queue is full; try again")
	ErrInvalidCursor   = errors.New("invalid page cursor")
	ErrGymAlreadyExist = errors.New("gym already exists")
)

// Member is one directory record.
type Member struct {
	Card           string `json:"card"` // normalized
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSigned   string `json:"waiverSigned"` // YYYY-MM-DD, "" when unsigned
	BelayCertified bool   `json:"belayCertified"`
}

// MemberPatch updates the non-nil fields.
type MemberPatch struct {
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverSigned   *string `json:"waiverSigned,omitempty"`
	BelayCertified *bool   `json:"belayCertified,omitempty"`
}

type CheckIn struct {
	Seq  int64     `json:"seq"`
	Card string    `json:"card"`
	At   time.Time `json:"at"`
}

type Page struct {
	Entries []CheckIn // newest first
	Cursor  int64     // pass back to re-read exactly this page
	Next    int64     // cursor of the next older page
	HasMore bool
}

// NormalizeCard removes all whitespace and upper-cases.
func NormalizeCard(card string) (string, error) {
	var b strings.Builder
	for _, r := range card {
		if unicode.IsSpace(r) {
			continue
		}
		b.WriteRune(unicode.ToUpper(r))
	}
	n := b.String()
	if n == "" || len(n) > 64 || strings.ContainsAny(n, "/") {
		return "", ErrInvalidCard
	}
	return n, nil
}

var gymIDRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

func NormalizeGymID(id string) (string, error) {
	id = strings.ToLower(strings.TrimSpace(id))
	if !gymIDRe.MatchString(id) {
		return "", ErrInvalidGymID
	}
	return id, nil
}

func GymFlowID(gymID string) string { return "gym-" + gymID }
func shardIndex(card string) int {
	h := fnv.New32a()
	h.Write([]byte(card))
	return int(h.Sum32() % DirectoryShards)
}
func ShardFlowID(gymID string, i int) string { return fmt.Sprintf("gym-%s.dir.%02d", gymID, i) }
func SegmentFlowID(gymID string, s int) string {
	return fmt.Sprintf("gym-%s.log.%06d", gymID, s)
}
func chunkKey(c int64) string { return fmt.Sprintf("%012d", c) }
