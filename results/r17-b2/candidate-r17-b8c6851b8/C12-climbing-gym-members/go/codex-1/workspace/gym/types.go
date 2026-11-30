package gym

import (
	"fmt"
	"strings"
	"time"
	"unicode"
)

const PageSize = 100

type Member struct {
	CardNumber     string `json:"card_number"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiver_signed_on"`
	BelayCertified bool   `json:"belay_certified"`
	Revision       uint64 `json:"revision"`
}

type Registration struct {
	OperationID    string `json:"operation_id"`
	CardNumber     string `json:"card_number"`
	Name           string `json:"name"`
	Tier           string `json:"tier"`
	WaiverSignedOn string `json:"waiver_signed_on"`
	BelayCertified bool   `json:"belay_certified"`
}

type Update struct {
	OperationID      string  `json:"operation_id"`
	CardNumber       string  `json:"card_number"`
	ExpectedRevision uint64  `json:"expected_revision"`
	Name             *string `json:"name,omitempty"`
	Tier             *string `json:"tier,omitempty"`
	WaiverSignedOn   *string `json:"waiver_signed_on,omitempty"`
	BelayCertified   *bool   `json:"belay_certified,omitempty"`
}

type Visit struct {
	OperationID string `json:"operation_id"`
	CardNumber  string `json:"card_number"`
}

type CheckIn struct {
	Sequence   uint64    `json:"sequence"`
	CardNumber string    `json:"card_number"`
	Time       time.Time `json:"time"`
}

type Page struct {
	Entries    []CheckIn `json:"entries"`
	Cursor     string    `json:"cursor"`
	NextCursor string    `json:"next_cursor,omitempty"`
}

type Rejection string

func (r Rejection) Error() string { return string(r) }

const (
	ErrInvalidCard      Rejection = "invalid membership card number"
	ErrInvalidMember    Rejection = "name, tier and waiver date (YYYY-MM-DD) are required"
	ErrInvalidOperation Rejection = "operation ID must contain 1 to 128 characters without surrounding whitespace"
	ErrOperationReused  Rejection = "operation ID already used with different input"
	ErrDuplicateMember  Rejection = "member already registered"
	ErrMemberNotFound   Rejection = "member not found"
	ErrInvalidPatch     Rejection = "update requires a revision and at least one field"
	ErrStaleRevision    Rejection = "member changed, reload and retry"
	ErrGymUnavailable   Rejection = "gym directory and log are unavailable"
	ErrInvalidCursor    Rejection = "invalid check-in cursor for this gym run"
)

func normalizeCard(raw string) (string, error) {
	card := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return unicode.ToUpper(r)
	}, raw)
	if card == "" || len(card) > 128 || strings.ContainsFunc(card, unicode.IsControl) {
		return "", ErrInvalidCard
	}
	return card, nil
}

func validateOperation(id string) error {
	if id == "" || len(id) > 128 || id != strings.TrimSpace(id) || strings.ContainsFunc(id, unicode.IsControl) {
		return ErrInvalidOperation
	}
	return nil
}

func (m Member) validate() error {
	if strings.TrimSpace(m.Name) == "" || strings.TrimSpace(m.Tier) == "" {
		return ErrInvalidMember
	}
	if _, err := time.Parse(time.DateOnly, m.WaiverSignedOn); err != nil {
		return ErrInvalidMember
	}
	return nil
}

func (p Update) apply(m Member) (Member, error) {
	if p.ExpectedRevision == 0 || (p.Name == nil && p.Tier == nil && p.WaiverSignedOn == nil && p.BelayCertified == nil) {
		return Member{}, ErrInvalidPatch
	}
	if m.Revision != p.ExpectedRevision {
		return Member{}, ErrStaleRevision
	}
	if p.Name != nil {
		m.Name = *p.Name
	}
	if p.Tier != nil {
		m.Tier = *p.Tier
	}
	if p.WaiverSignedOn != nil {
		m.WaiverSignedOn = *p.WaiverSignedOn
	}
	if p.BelayCertified != nil {
		m.BelayCertified = *p.BelayCertified
	}
	m.Revision++
	return m, m.validate()
}

// Result transports domain rejections without depending on the SDK's wire error text.
type Result[T any] struct {
	Value     T         `json:"value"`
	Rejection Rejection `json:"rejection,omitempty"`
}

func (r Result[T]) Unwrap() (T, error) {
	if r.Rejection != "" {
		return r.Value, r.Rejection
	}
	return r.Value, nil
}

func flowID(gymID string) (string, error) {
	if gymID == "" || len(gymID) > 100 || strings.ContainsFunc(gymID, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_')
	}) {
		return "", fmt.Errorf("gym ID must have 1 to 100 letters, digits, hyphens or underscores")
	}
	return "gym-" + gymID, nil
}
