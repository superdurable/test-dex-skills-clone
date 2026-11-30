package travel

import "encoding/json"

// Durable payloads. JSON field names are durable: add fields, never rename.

const (
	ChunkSize     = 50 // messages per history chunk
	ModelWindow   = 30 // most recent messages sent to the model
	CompactAfter  = 40 // unsummarized messages that trigger compaction
	KeepRecent    = 10 // messages left out of a summary
	MaxModelCalls = 6  // model calls in one answer
	MaxMessageLen = 8000

	ModelFast    = "fast"
	ModelCareful = "careful"

	PhaseIdle   = "idle"
	PhaseActive = "active"

	SystemPrompt = "You are the company travel assistant. Follow the travel policy. " +
		"Booking and cancelling need the employee's approval."
)

type StartInput struct {
	EmployeeID string `json:"employeeId"`
}

type ToolCall struct {
	ID   string          `json:"id"`
	Name string          `json:"name"`
	Args json.RawMessage `json:"args"`
}

type Message struct {
	Seq        int64      `json:"seq"`
	Role       string     `json:"role"` // user, assistant, tool
	TurnID     string     `json:"turnId"`
	Text       string     `json:"text,omitempty"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	MessageID  string     `json:"messageId,omitempty"`
}

// HistoryChunk is one bounded page of the full history.
type HistoryChunk struct {
	StartSeq int64     `json:"startSeq"`
	Messages []Message `json:"messages"`
}

// HistoryMeta is the small index over the chunks and the model summary.
type HistoryMeta struct {
	NextSeq        int64  `json:"nextSeq"`
	Summary        string `json:"summary"`
	SummaryThrough int64  `json:"summaryThrough"` // messages with seq below this are in Summary
}

type QueuedMessage struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

type CallState struct {
	Call ToolCall `json:"call"`
	Done bool     `json:"done"`
}

type PendingApproval struct {
	CallID  string          `json:"callId"`
	Tool    string          `json:"tool"`
	Args    json.RawMessage `json:"args"`
	Digest  string          `json:"digest"` // identifies this exact request
	Decided bool            `json:"decided"`
}

// Turn is the state of the current (or last) answer.
type Turn struct {
	ID            string           `json:"id"`
	Phase         string           `json:"phase"`
	Model         string           `json:"model"`
	ModelCalls    int              `json:"modelCalls"`
	StopRequested bool             `json:"stopRequested"`
	Calls         []CallState      `json:"calls,omitempty"`
	Approval      *PendingApproval `json:"approval,omitempty"`
	Effect        string           `json:"effect,omitempty"` // call ID of a started booking or cancellation
}

func (t Turn) isActive(turnID string) bool { return t.Phase == PhaseActive && t.ID == turnID }

type ApprovalDecision struct {
	Approved bool `json:"approved"`
}

type TurnEvent struct {
	TurnID string `json:"turnId"`
	Kind   string `json:"kind"` // started, finished, stopped, failed
}

// Step inputs.
type TurnRef struct {
	TurnID string `json:"turnId"`
}

type ModelOutput struct {
	TurnID    string     `json:"turnId"`
	Text      string     `json:"text"`
	ToolCalls []ToolCall `json:"toolCalls,omitempty"`
}

type CallRef struct {
	TurnID string   `json:"turnId"`
	Call   ToolCall `json:"call"`
}

type ToolOutcome struct {
	TurnID string `json:"turnId"`
	CallID string `json:"callId"`
	Result string `json:"result"`
}

type SummaryOutput struct {
	Summary string `json:"summary"`
	Through int64  `json:"through"`
}

// RPC payloads.
type SendMessageInput struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

type SendMessageResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type StopInput struct {
	TurnID string `json:"turnId"`
}

type StopResult struct {
	Status string `json:"status"` // stopping, stopped-after-effect, no-active-answer
}

type DecideApprovalInput struct {
	CallID        string `json:"callId"`
	RequestDigest string `json:"requestDigest"`
	Approved      bool   `json:"approved"`
}

type DecideApprovalResult struct {
	Status string `json:"status"` // accepted, already-decided, stale, mismatch
}

type SetModelInput struct {
	Model string `json:"model"`
}

type SetModelResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

type HistoryPage struct {
	Found     bool      `json:"found"`
	Token     string    `json:"token"`
	Messages  []Message `json:"messages"` // newest first
	OlderPage string    `json:"olderPage"`
}

type Snapshot struct {
	ModelPreference string          `json:"modelPreference"`
	Turn            Turn            `json:"turn"`
	NextSeq         int64           `json:"nextSeq"`
	SummaryThrough  int64           `json:"summaryThrough"` // messages below this are summarized for the model
	Latest          HistoryPage     `json:"latest"`
	Queued          []QueuedMessage `json:"queued"`
}
