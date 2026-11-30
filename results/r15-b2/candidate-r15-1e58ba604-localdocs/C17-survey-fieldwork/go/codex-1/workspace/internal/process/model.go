package process

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"

	"surveys/internal/panel"
)

var (
	ErrInvalid  = errors.New("invalid input")
	ErrConflict = errors.New("conflict")
	ErrPending  = errors.New("report is pending")
)

const (
	fieldworkLimit  = 30 * 24 * time.Hour
	providerPoll    = 3 * time.Second
	studyPoll       = time.Second
	retryStartDelay = 10 * time.Second
)

type StudyInput struct {
	Number        string   `json:"study_number"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

type FieldworkInput struct {
	Number        string `json:"fieldwork_number"`
	PanelID       string `json:"panel_id"`
	Questionnaire string `json:"questionnaire"`
}

type FieldworkAttempt struct {
	FieldworkInput
	Attempt   int    `json:"attempt"`
	RequestID string `json:"request_id,omitempty"`
}

type FieldworkOutcome struct {
	panel.Result
	Reason string `json:"reason,omitempty"`
}

type PanelOutcome struct {
	PanelID         string `json:"panel_id"`
	FieldworkNumber string `json:"fieldwork_number"`
	FieldworkOutcome
}

type Report struct {
	StudyNumber      string         `json:"study_number"`
	Kind             string         `json:"kind"`
	Panels           []PanelOutcome `json:"panels"`
	StoppedFieldwork []string       `json:"stopped_fieldwork_numbers"`
}

var fieldworkNumberPattern = regexp.MustCompile(`^[A-Za-z0-9._~-]{1,400}$`)

func validateStudy(input StudyInput) error {
	if !validText(input.Number, 128) || !validText(input.Questionnaire, 16<<10) {
		return fmt.Errorf("%w: study_number and questionnaire are required", ErrInvalid)
	}
	if input.Kind != "full" && input.Kind != "quick" {
		return fmt.Errorf("%w: kind must be full or quick", ErrInvalid)
	}
	if len(input.Panels) < 2 || len(input.Panels) > 500 {
		return fmt.Errorf("%w: provide between 2 and 500 panels", ErrInvalid)
	}
	seen := make(map[string]bool, len(input.Panels))
	for _, id := range input.Panels {
		if !validText(id, 128) || seen[id] {
			return fmt.Errorf("%w: panel IDs must be nonempty and unique", ErrInvalid)
		}
		seen[id] = true
	}
	return nil
}

func ValidateFieldworkNumber(number string) error {
	if !fieldworkNumberPattern.MatchString(number) || number == "." || number == ".." {
		return fmt.Errorf("%w: fieldwork_number must use URL-safe letters, digits, dots, underscores, tildes or hyphens", ErrInvalid)
	}
	return nil
}

func validText(value string, maxLength int) bool {
	return strings.TrimSpace(value) != "" && len(value) <= maxLength
}

func studyFieldworkNumber(study, panelID string) string {
	return "FW-" + base64.RawURLEncoding.EncodeToString([]byte(study)) + "." +
		base64.RawURLEncoding.EncodeToString([]byte(panelID))
}

func digest(value any) string {
	// All callers supply JSON-encodable structs, strings, or slices of strings.
	data, _ := json.Marshal(value)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func studyID(number string) string {
	return "study-" + digest(number)
}

func fieldworkID(number string, attempt int) string {
	return fmt.Sprintf("fieldwork-%s-%d", digest(number), attempt)
}

// Most fieldwork runs for days. Check promptly at start and use a slower
// cadence once the job is established.
func pollInterval(ctx dex.Context, initial, ongoing time.Duration) time.Duration {
	if time.Since(ctx.FlowStartedAt()) >= time.Minute {
		return ongoing
	}
	return initial
}
