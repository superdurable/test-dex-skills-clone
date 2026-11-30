// Package travel is the durable travel assistant: one long-lived Dex Flow per employee.
package travel

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Tuning constants.
const (
	// recentKeep is how many of the newest messages stay verbatim after a compaction.
	recentKeep = 12
	// compactAbove is the size of the recent window that triggers a compaction.
	compactAbove = 24
	// recentHardCap bounds the window even if compaction keeps failing.
	recentHardCap = 80
	// maxToolRounds bounds tool calls inside one answer.
	maxToolRounds = 8
	// MaxPageSize is the largest history page.
	MaxPageSize = 100
	// MaxMessageChars bounds one user message.
	MaxMessageChars = 20000
)

// Model names.
const (
	ModelFast    = "fast"
	ModelCareful = "careful"
)

// Message is one entry of the saved conversation. Seq is gapless and starts at 1.
type Message struct {
	Seq        int64      `json:"seq"`
	Role       string     `json:"role"`           // user | assistant | tool
	Kind       string     `json:"kind,omitempty"` // "" | notice
	Content    string     `json:"content,omitempty"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	Model      string     `json:"model,omitempty"`
	At         time.Time  `json:"at"`
}

// ToolCall is a tool request of the model. ID is chosen by this application.
type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// UserMessage is a message waiting in the inbox.
type UserMessage struct {
	ID     string    `json:"id"`
	Text   string    `json:"text"`
	SentAt time.Time `json:"sentAt"`
}

// PendingCall is the tool request of the current answer that is waiting for approval or running.
type PendingCall struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Arguments   string `json:"arguments"`
	Mutation    bool   `json:"mutation"`
	Status      string `json:"status"` // awaiting_approval | running | rejected
	Description string `json:"description"`
}

// TurnState is the state of the current (or last) answer. All writers hold the Turn lock.
type TurnState struct {
	Seq           int64        `json:"seq"` // Seq of the user message being answered
	Active        bool         `json:"active"`
	StopRequested bool         `json:"stopRequested"`
	Model         string       `json:"model"`
	Round         int          `json:"round"`
	Pending       *PendingCall `json:"pending,omitempty"`
}

// HistoryMeta tracks the next message number.
type HistoryMeta struct {
	NextSeq int64 `json:"nextSeq"`
}

// SummaryState is the compacted older history that the model receives.
type SummaryState struct {
	Text           string `json:"text"`
	CoveredThrough int64  `json:"coveredThrough"`
}

// AnswerEvent is one live event of the answer stream.
type AnswerEvent struct {
	Turn int64  `json:"turn"`
	Kind string `json:"kind"` // start | delta | approval | done | stopped | notice
	Text string `json:"text,omitempty"`
}

var (
	// Employee is the employee that owns the conversation.
	Employee = dex.DefineAttribute[string]("employee")
	// ModelPref is the employee's chosen model; a turn copies it when it starts.
	ModelPref = dex.DefineAttribute[string]("model-pref")
	// Turn is the answer in progress. It is the lock of every conversation write.
	Turn = dex.DefineAttribute[TurnState]("turn")
	// Meta numbers the messages.
	Meta = dex.DefineAttribute[HistoryMeta]("history-meta")
	// Messages is the full saved history, one instance per message, key = HistoryKey(seq).
	Messages = dex.DefineAttributeMap[Message]("history")
	// Recent holds the messages not yet folded into the summary.
	Recent = dex.DefineAttribute[[]Message]("recent")
	// Summary covers every message older than Recent.
	Summary = dex.DefineAttribute[SummaryState]("summary")

	// Inbox queues the employee's messages in the order sent.
	Inbox = dex.DefineChannel[UserMessage]("inbox")
	// Answer streams the answer while it is written.
	Answer = dex.DefineStream[AnswerEvent]("answer", 4<<20)
)
