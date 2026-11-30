// Package studies models survey studies and their per-panel fieldwork as Dex Flows.
package studies

import (
	"fmt"
	"time"
)

const (
	KindFull  = "full"
	KindQuick = "quick"

	MinPanels = 2
	MaxPanels = 500

	// FieldworkMaxDuration is how long any fieldwork may run before it ends on its own.
	FieldworkMaxDuration = 30 * 24 * time.Hour

	// Fieldwork outcome statuses.
	OutcomeCompleted = "completed" // ended with a response count
	OutcomeFailed    = "failed"    // ended with a failure
	OutcomeStopped   = "stopped"   // stopped on request before it ended
)

// StudyRequest is the start input of a study.
type StudyRequest struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	Panels        []string `json:"panels"`
}

// FieldworkRequest is the start input of one fieldwork. StudyNumber is empty when the
// fieldwork team or another team starts it directly.
type FieldworkRequest struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	Questionnaire   string `json:"questionnaire"`
	StudyNumber     string `json:"studyNumber,omitempty"`
}

// FieldworkOutcome is how one fieldwork ended.
type FieldworkOutcome struct {
	Status    string `json:"status"`
	Responses int    `json:"responses,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// IsEnded reports whether the fieldwork ended by itself (with a count or a failure).
func (outcome FieldworkOutcome) IsEnded() bool {
	return outcome.Status == OutcomeCompleted || outcome.Status == OutcomeFailed
}

// FieldworkEnd carries a fieldwork request together with the outcome it is about to record.
type FieldworkEnd struct {
	Request FieldworkRequest `json:"request"`
	Outcome FieldworkOutcome `json:"outcome"`
}

// FieldworkReport is sent by a fieldwork to its study when it has an outcome.
type FieldworkReport struct {
	FieldworkNumber string           `json:"fieldworkNumber"`
	Outcome         FieldworkOutcome `json:"outcome"`
}

// StopFieldworkResult tells the caller what the stop request found.
type StopFieldworkResult struct {
	// AlreadyEnded is true when the fieldwork already had an outcome; Outcome holds it.
	AlreadyEnded bool             `json:"alreadyEnded"`
	Outcome      FieldworkOutcome `json:"outcome"`
}

// FieldworkRecord is the study's record of one of its fieldworks.
type FieldworkRecord struct {
	PanelID         string            `json:"panelId"`
	FieldworkNumber string            `json:"fieldworkNumber"`
	Outcome         *FieldworkOutcome `json:"outcome,omitempty"` // nil while running
}

// PanelResult is one panel's line in a study report.
type PanelResult struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	Failed          bool   `json:"failed"`
	Responses       int    `json:"responses"`
	FailureReason   string `json:"failureReason,omitempty"`
}

// StudyReport is what researchers read.
type StudyReport struct {
	StudyNumber string `json:"studyNumber"`
	Kind        string `json:"kind"`
	// Panels lists every panel whose fieldwork ended: all panels of a full study, the
	// panels that had ended when a quick study closed.
	Panels []PanelResult `json:"panels"`
	// StoppedFieldworks lists the fieldwork numbers stopped when a quick study closed.
	StoppedFieldworks []string `json:"stoppedFieldworks,omitempty"`
}

// StudyFlowID is the Flow ID of a study.
func StudyFlowID(studyNumber string) string { return "study-" + studyNumber }

// FieldworkNumberFor derives the fieldwork number of the index-th panel of a study.
func FieldworkNumberFor(studyNumber string, index int) string {
	return fmt.Sprintf("FW-%s-%03d", studyNumber, index+1)
}

// ValidateStudyRequest checks the business limits of a study.
func ValidateStudyRequest(request StudyRequest) error {
	if request.StudyNumber == "" {
		return fmt.Errorf("study number is required")
	}
	if request.Questionnaire == "" {
		return fmt.Errorf("questionnaire is required")
	}
	if request.Kind != KindFull && request.Kind != KindQuick {
		return fmt.Errorf("kind must be %q or %q", KindFull, KindQuick)
	}
	if n := len(request.Panels); n < MinPanels || n > MaxPanels {
		return fmt.Errorf("a study needs %d to %d panels, got %d", MinPanels, MaxPanels, n)
	}
	seen := map[string]bool{}
	for _, panel := range request.Panels {
		if panel == "" || seen[panel] {
			return fmt.Errorf("panel IDs must be non-empty and unique")
		}
		seen[panel] = true
	}
	return nil
}
