package survey

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	Running   = "running"
	Starting  = "starting"
	Completed = "completed"
	Failed    = "failed"
	Stopped   = "stopped"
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

type Outcome struct {
	Status        string `json:"status"`
	ResponseCount *int   `json:"response_count,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

func (o Outcome) Terminal() bool {
	return o.Status == Completed || o.Status == Failed || o.Status == Stopped
}

type FieldworkState struct {
	Input   FieldworkInput `json:"fieldwork"`
	RunID   string         `json:"run_id"`
	Outcome Outcome        `json:"outcome"`
}

type PanelResult struct {
	PanelID         string `json:"panel_id"`
	FieldworkNumber string `json:"fieldwork_number"`
	Outcome
}

type Report struct {
	StudyNumber string        `json:"study_number"`
	Kind        string        `json:"kind"`
	Panels      []PanelResult `json:"panels"`
	Stopped     []string      `json:"stopped_fieldwork_numbers"`
}

type StudyView struct {
	StudyState
	FieldworkNumbers map[string]string `json:"fieldwork_numbers"`
}

type StudyState struct {
	Input  StudyInput `json:"study"`
	Status string     `json:"status"`
	Report *Report    `json:"report,omitempty"`
}

func (s StudyInput) Validate() error {
	if strings.TrimSpace(s.Number) == "" || strings.TrimSpace(s.Questionnaire) == "" {
		return errors.New("study_number and questionnaire are required")
	}
	if s.Kind != "full" && s.Kind != "quick" {
		return errors.New("kind must be full or quick")
	}
	if len(s.Panels) < 2 || len(s.Panels) > 500 {
		return errors.New("a study must have between 2 and 500 panels")
	}
	seen := make(map[string]bool, len(s.Panels))
	for _, panel := range s.Panels {
		if strings.TrimSpace(panel) == "" || seen[panel] {
			return fmt.Errorf("panel IDs must be nonempty and unique: %q", panel)
		}
		seen[panel] = true
	}
	return nil
}

func (f FieldworkInput) Validate() error {
	if strings.TrimSpace(f.Number) == "" || strings.TrimSpace(f.PanelID) == "" || strings.TrimSpace(f.Questionnaire) == "" {
		return errors.New("fieldwork_number, panel_id, and questionnaire are required")
	}
	return nil
}

func studyID(number string) string     { return "study-" + encodeNumber(number) }
func fieldworkID(number string) string { return "fieldwork-" + encodeNumber(number) }

func encodeNumber(number string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(number))
}

func fieldworkNumber(study, panel string) string {
	return "FW." + encodeNumber(study) + "." + encodeNumber(panel)
}

func requestKey(purpose string, input any) string {
	encoded, _ := json.Marshal(input)
	hash := sha256.Sum256(encoded)
	return purpose + "-" + hex.EncodeToString(hash[:])
}
