// Package app is the travel assistant: one durable Dex Flow per employee.
package app

import (
	"errors"
	"fmt"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	flowPrefix = "travel-"

	ModelFast    = "fast"
	ModelCareful = "careful"

	// Call statuses of one tool call inside a turn.
	callPlanned  = "planned"           // chosen by the model, not yet started
	callAwaiting = "awaiting_approval" // write tool, waiting for the employee
	callDecided  = "decided"           // employee answered, not yet admitted
	callAdmitted = "admitted"          // approved write: will run and must finish
	callDone     = "done"
	callCanceled = "canceled"

	roleUser      = "user"
	roleAssistant = "assistant"
	roleTool      = "tool"
	roleNotice    = "notice" // shown in history, never sent to the model

	maxToolIterations = 8
)

// FlowID is the one conversation of an employee.
func FlowID(employee string) string { return flowPrefix + employee }

func msgKey(seq int64) string { return fmt.Sprintf("%012d", seq) }

// ToolCall is a tool call the model asked for. ID is our own request ID, derived from the
// durable turn position, never the model's call ID (a scripted or buggy model may repeat those).
type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// Message is one entry of the saved history. Seq is dense and starts at 1.
type Message struct {
	Seq        int64      `json:"seq"`
	Role       string     `json:"role"`
	Content    string     `json:"content,omitempty"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	ToolName   string     `json:"toolName,omitempty"`
	Turn       int64      `json:"turn,omitempty"`
	At         string     `json:"at"`
}

// ConversationMeta is written only by Steps that hold the turn-state lock.
type ConversationMeta struct {
	NextSeq           int64  `json:"nextSeq"`
	Summary           string `json:"summary,omitempty"`
	SummarizedThrough int64  `json:"summarizedThrough"`
}

type CallState struct {
	ToolCall
	Status   string `json:"status"`
	Hash     string `json:"hash,omitempty"`
	Approved bool   `json:"approved,omitempty"`
}

// TurnState is the state of the answer being produced. All writers hold its lock.
type TurnState struct {
	Active        bool        `json:"active"`
	Turn          int64       `json:"turn"` // Seq of the user message that started it
	Model         string      `json:"model,omitempty"`
	Status        string      `json:"status"`
	StopRequested bool        `json:"stopRequested,omitempty"`
	Iterations    int         `json:"iterations"`
	Calls         []CallState `json:"calls,omitempty"`
}

type UserMessage struct {
	ID     string `json:"id"`
	Text   string `json:"text"`
	SentAt string `json:"sentAt"`
}

type ApprovalDecision struct {
	RequestID string `json:"requestId"`
	Approve   bool   `json:"approve"`
}

type AnswerDelta struct {
	Turn    int64  `json:"turn"`
	Attempt int32  `json:"attempt"` // a higher attempt restarts the text of that turn
	Text    string `json:"text,omitempty"`
	Done    bool   `json:"done,omitempty"`
}

var (
	MetaAttr          = dex.DefineAttribute[ConversationMeta]("conversation-meta")
	TurnStateAttr     = dex.DefineAttribute[TurnState]("turn-state")
	ModelChoiceAttr   = dex.DefineAttribute[string]("model-choice")
	Messages          = dex.DefineAttributeMap[Message]("messages")
	Inbox             = dex.DefineChannel[UserMessage]("inbox")
	ApprovalDecisions = dex.DefineChannel[ApprovalDecision]("approval-decisions")
	Answer            = dex.DefineStream[AnswerDelta]("answer", 8<<20)
)

func isNotFound(err error) bool {
	var nf *dex.AttributeNotFoundError
	return errors.As(err, &nf)
}

func isWriteTool(name string) bool { return name == "book_flight" || name == "cancel_booking" }
