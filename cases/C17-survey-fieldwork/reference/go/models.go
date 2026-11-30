package surveyfieldwork

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"time"
)

const (
	MinPanels = 2
	MaxPanels = 500

	StudyKindFull  = "full"
	StudyKindQuick = "quick"

	// FieldworkTimeout ends every fieldwork on its own after 30 days.
	FieldworkTimeout = 30 * 24 * time.Hour

	// fieldworkFlowType is the registered Flow type of FieldworkFlow.
	fieldworkFlowType = "FieldworkFlow"
)

// Fieldwork record statuses that are not a terminal Flow status.
const (
	// FieldworkPending marks fieldwork whose start the study has not decided yet.
	FieldworkPending = "pending"
	// FieldworkStarted marks fieldwork whose run the study started or claimed and has not seen end.
	FieldworkStarted = "started"
	// FieldworkRejected marks a fieldwork number that another request owns: an admission
	// failure that never counts toward the quorum.
	FieldworkRejected = "rejected"
	// FieldworkUnavailable marks a claimed run that can no longer be read.
	FieldworkUnavailable = "unavailable"
	// FieldworkStoppedAtClose marks a claimed run the study asked to stop when it closed.
	FieldworkStoppedAtClose = "stopped"
	// FieldworkStopping marks a claimed run on the committed stop list of a closing study.
	FieldworkStopping = "stopping"
)

// TrackingIntervals sets how the study reads a fieldwork that has not been seen to end.
type TrackingIntervals struct {
	// Reconcile is the normal interval between reads; it catches failures, timeouts, and stops.
	Reconcile time.Duration
	// Confirm is the shorter interval after a report arrived while the fieldwork still ran.
	Confirm time.Duration
}

// DefaultTrackingIntervals reads every hour, and 30 seconds after an early report.
var DefaultTrackingIntervals = TrackingIntervals{Reconcile: time.Hour, Confirm: 30 * time.Second}

// SurveyStudy is the start input of one study.
type SurveyStudy struct {
	StudyNumber   string   `json:"studyNumber"`
	Questionnaire string   `json:"questionnaire"`
	Kind          string   `json:"kind"`
	PanelIDs      []string `json:"panelIds"`
}

// FieldworkRequest is the start input of one fieldwork and its persisted business identity.
// Its Flow ID is FieldworkNumber.
type FieldworkRequest struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	// StudyFlowID is the study to report to; empty when another team started the fieldwork.
	StudyFlowID   string `json:"studyFlowId,omitempty"`
	Questionnaire string `json:"questionnaire"`
	PanelID       string `json:"panelId"`
}

// FieldworkResult is the response count of one completed fieldwork.
type FieldworkResult struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	PanelID         string `json:"panelId"`
	ResponseCount   int    `json:"responseCount"`
}

// FieldworkReport is what a fieldwork run sends to its study before it completes.
type FieldworkReport struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	RunID           string `json:"runId"`
	ResponseCount   int    `json:"responseCount"`
}

// FieldworkRecord is the study's record of one fieldwork, keyed by its fieldwork number.
// RunID is the claimed run; a report only caches ResponseCount, and a read of the
// claimed run fills the terminal Status.
type FieldworkRecord struct {
	PanelID       string `json:"panelId"`
	Status        string `json:"status"`
	RunID         string `json:"runId,omitempty"`
	ResponseCount *int   `json:"responseCount,omitempty"`
}

// TrackedFieldwork is the input of the Step that tracks one claimed fieldwork run.
type TrackedFieldwork struct {
	FieldworkNumber string `json:"fieldworkNumber"`
	RunID           string `json:"runId"`
	// ConfirmSoon is true after a report arrived while the run still ran.
	ConfirmSoon bool `json:"confirmSoon,omitempty"`
}

// FieldworkStartResult is what the unlocked start Step found: the run to claim, or none.
type FieldworkStartResult struct {
	Request FieldworkRequest `json:"request"`
	// RunID is the started or matching run; empty when another request owns the number.
	RunID string `json:"runId,omitempty"`
}

// FieldworkEndObservation is a terminal state the unlocked tracking Step read for a claimed run.
type FieldworkEndObservation struct {
	FieldworkNumber string          `json:"fieldworkNumber"`
	RunID           string          `json:"runId"`
	Ended           FieldworkRecord `json:"ended"`
}

// FieldworkStopItem is one claimed fieldwork on a closing study's stop list, with its record.
type FieldworkStopItem struct {
	FieldworkNumber string          `json:"fieldworkNumber"`
	Record          FieldworkRecord `json:"record"`
}

// FieldworkStopList is the committed stop list, or the outcomes after the stops.
type FieldworkStopList struct {
	Items []FieldworkStopItem `json:"items"`
}

// AdmissionWait is the input of the Step that waits for every start decision.
type AdmissionWait struct {
	Kind       string `json:"kind"`
	PanelCount int    `json:"panelCount"`
}

// QuorumWait is the input of the Step that closes a study.
type QuorumWait struct {
	// EndedNeeded counts ended admitted fieldwork: all of it for a full study, and half of
	// the panels (rounded up, at most the admitted count) for a quick one.
	EndedNeeded int `json:"endedNeeded"`
}

// EndedPanel is one panel whose fieldwork ended: with a response count, or failed.
type EndedPanel struct {
	PanelID         string `json:"panelId"`
	FieldworkNumber string `json:"fieldworkNumber"`
	// Status is completed, failed, canceled, terminated, or unavailable.
	Status        string `json:"status"`
	Failed        bool   `json:"failed"`
	ResponseCount *int   `json:"responseCount,omitempty"`
}

// StudyReport is what researchers read.
type StudyReport struct {
	StudyNumber             string       `json:"studyNumber"`
	Kind                    string       `json:"kind"`
	Closed                  bool         `json:"closed"`
	EndedPanels             []EndedPanel `json:"endedPanels"`
	StoppedFieldworkNumbers []string     `json:"stoppedFieldworkNumbers"`
	// RejectedFieldworkNumbers could not be started because another request owns them.
	RejectedFieldworkNumbers []string `json:"rejectedFieldworkNumbers"`
}

// StopFieldworkRequest asks one specific fieldwork run to end through its own Steps.
type StopFieldworkRequest struct {
	// RunID is the run to stop; any other run under the same fieldwork number ignores the request.
	RunID  string `json:"runId"`
	Reason string `json:"reason"`
	// StopSource is the stopping study's stop Request ID; the run records it with the stop.
	StopSource string `json:"stopSource"`
}

// fieldworkStopSource is the stop Request ID a study uses for one claimed run.
func fieldworkStopSource(studyFlowID, runID string) string {
	return "stop:" + studyFlowID + ":" + runID
}

// FieldworkNumber is the fieldwork number of one panel of a study; it is the fieldwork's Flow ID.
// The prefix is the study number's length in UTF-8 bytes, so ("A-B", "C") and ("A", "B-C") differ.
func FieldworkNumber(studyNumber, panelID string) string {
	return "fieldwork-" + strconv.Itoa(len(studyNumber)) + "-" + studyNumber + "-" + panelID
}

func quorumOf(panelCount int) int {
	return (panelCount + 1) / 2
}

func fieldworkRequests(studyFlowID string, study SurveyStudy) []FieldworkRequest {
	requests := make([]FieldworkRequest, 0, len(study.PanelIDs))
	for _, panelID := range study.PanelIDs {
		requests = append(requests, FieldworkRequest{
			FieldworkNumber: FieldworkNumber(study.StudyNumber, panelID),
			StudyFlowID:     studyFlowID,
			Questionnaire:   study.Questionnaire,
			PanelID:         panelID,
		})
	}
	return requests
}

// requestIDOf derives a start Request ID from the complete start request.
// A retried start sends the same ID; any other request for the same Flow ID sends another.
// It returns an error only when the request cannot be encoded.
func requestIDOf(purpose string, parts ...any) (string, error) {
	encoded, err := json.Marshal(append([]any{purpose}, parts...))
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(encoded)
	return purpose + ":" + hex.EncodeToString(digest[:]), nil
}

// FieldworkAssignmentKey is the searchable business identity of one fieldwork request.
// Every start writes it to FieldworkAssignmentKeyAttribute.
func FieldworkAssignmentKey(request FieldworkRequest) (string, error) {
	return requestIDOf("assignment", request)
}

// fieldworkStartRequestID binds the start Request ID to the whole fieldwork start.
func fieldworkStartRequestID(request FieldworkRequest) (string, error) {
	return requestIDOf("start-fieldwork", fieldworkFlowType, request,
		int64(FieldworkTimeout/time.Second), "disallow")
}
