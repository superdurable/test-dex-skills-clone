// Package travel is a durable per-employee travel assistant built on Dex.
package travel

import (
	"time"
)

// ToolCall is one model-requested tool call. ID is chosen by this application
// (never by the model) so it is stable across retries and unique for the life of the conversation.
type ToolCall struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Arguments   string `json:"arguments"`
	Fingerprint string `json:"fingerprint"`
}

// Message is one entry of the conversation history.
type Message struct {
	Seq        int64      `json:"seq"`
	Role       string     `json:"role"` // user | assistant | tool
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	Stopped    bool       `json:"stopped,omitempty"`
	At         time.Time  `json:"at"`
}

// Meta is the small conversation index. History itself lives in HistoryMap, one instance per message.
type Meta struct {
	Employee    string `json:"employee"`
	NextSeq     int64  `json:"nextSeq"`
	Summary     string `json:"summary"`
	SummaryUpto int64  `json:"summaryUpto"` // messages with Seq <= SummaryUpto are folded into Summary
}

// Approval is a tool request waiting for the employee's explicit decision.
type Approval struct {
	Call ToolCall `json:"call"`
}

// Turn is the state of the answer being produced.
type Turn struct {
	Active        bool      `json:"active"`
	ID            int64     `json:"id"` // Seq of the user message being answered
	Model         string    `json:"model"`
	Round         int       `json:"round"`
	StopRequested bool      `json:"stopRequested"`
	Pending       *ToolCall `json:"pending,omitempty"`  // the tool call without a recorded result
	InFlight      bool      `json:"inFlight"`           // a booking/cancellation was approved and has started or is queued
	Approval      *Approval `json:"approval,omitempty"` // waiting for the employee
}

// QueuedMessage is an employee message that is sent but not yet answered.
type QueuedMessage struct {
	ID     string    `json:"id"`
	Text   string    `json:"text"`
	SentAt time.Time `json:"sentAt"`
}

// Decision is the employee's answer to an approval request.
type Decision struct {
	CallID      string `json:"callId"`
	Fingerprint string `json:"fingerprint"`
	Approved    bool   `json:"approved"`
}

// StreamEvent is live answer text. Readers replace it with committed history.
type StreamEvent struct {
	TurnID int64  `json:"turnId"`
	Round  int    `json:"round"`
	Reset  bool   `json:"reset,omitempty"`
	Delta  string `json:"delta,omitempty"`
}

const (
	ModelFast    = "fast"
	ModelCareful = "careful"
)
