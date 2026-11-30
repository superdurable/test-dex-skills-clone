package gym

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const PageSize = 100

var (
	ErrGymClosed     = errors.New("gym is closing or closed")
	ErrMemberMissing = errors.New("member does not exist")
	ErrMemberExists  = errors.New("card number is already registered")
	ErrMemberBusy    = errors.New("member is being changed, try again")
	ErrInvalidCursor = errors.New("invalid log cursor for this gym")
	cardPattern      = regexp.MustCompile(`^[A-Z0-9-]{1,32}$`)
	gymIDPattern     = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
)

type Member struct {
	CardNumber     string `json:"card_number"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverDate     string `json:"waiver_date"`
	BelayCertified bool   `json:"belay_certified"`
}

// MemberPatch leaves omitted fields as they were, including a false certification.
type MemberPatch struct {
	Name           *string `json:"name,omitempty"`
	Tier           *string `json:"tier,omitempty"`
	WaiverDate     *string `json:"waiver_date,omitempty"`
	BelayCertified *bool   `json:"belay_certified,omitempty"`
}

func (p MemberPatch) apply(member *Member) {
	if p.Name != nil {
		member.Name = *p.Name
	}
	if p.Tier != nil {
		member.Tier = *p.Tier
	}
	if p.WaiverDate != nil {
		member.WaiverDate = *p.WaiverDate
	}
	if p.BelayCertified != nil {
		member.BelayCertified = *p.BelayCertified
	}
}

func canonicalCard(card string) (string, error) {
	card = strings.ToUpper(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, card))
	if !cardPattern.MatchString(card) {
		return "", errors.New("card number must contain 1 to 32 letters, digits or hyphens")
	}
	return card, nil
}

func canonicalMember(member Member) (Member, error) {
	member.Name = strings.TrimSpace(member.Name)
	member.Tier = strings.TrimSpace(member.Tier)
	if len(member.Name) == 0 || len(member.Name) > 160 {
		return Member{}, errors.New("name must contain 1 to 160 UTF-8 bytes")
	}
	if len(member.Tier) == 0 || len(member.Tier) > 40 {
		return Member{}, errors.New("tier must contain 1 to 40 UTF-8 bytes")
	}
	if member.WaiverDate != "" {
		if _, err := time.Parse(time.DateOnly, member.WaiverDate); err != nil {
			return Member{}, errors.New("waiver date must use YYYY-MM-DD")
		}
	}
	return member, nil
}

func flowID(gymID string) (string, error) {
	if !gymIDPattern.MatchString(gymID) {
		return "", fmt.Errorf("invalid gym ID %q", gymID)
	}
	return "gym-" + gymID, nil
}

type CheckIn struct {
	CardNumber string    `json:"card_number"`
	Time       time.Time `json:"time"`
}

type LogPage struct {
	Entries    []CheckIn `json:"entries"`
	Cursor     string    `json:"cursor"`
	NextCursor string    `json:"next_cursor,omitempty"`
}

// Compact on-disk fields keep the log within the configured Flow state budget.
type logEntry struct {
	Card   string `json:"c"`
	Micros int64  `json:"t"`
}

func (e logEntry) checkIn() CheckIn {
	return CheckIn{CardNumber: e.Card, Time: time.UnixMicro(e.Micros).UTC()}
}

type logPosition struct {
	Count      uint64 `json:"count"`
	LastMicros int64  `json:"last_micros"`
}

type lifecycle struct {
	Epoch  string `json:"epoch"`
	Status string `json:"status"`
}
