package conversation

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

const (
	generating        = "generating"
	readingTool       = "reading_tool"
	awaitingApproval  = "awaiting_approval"
	approved          = "approved"
	executingMutation = "executing_mutation"
	finalizing        = "finalizing"

	maxQueue           = 512
	MaxMessageBytes    = 8192
	maxAnswerBytes     = 32768
	maxToolResultBytes = 32768
	recentTurns        = 8
	maxModelRounds     = 8
)

type Function struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type ToolCall struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Function Function `json:"function"`
}

type ChatMessage struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type Entry struct {
	ChatMessage
	RequestID string `json:"request_id,omitempty"`
	Outcome   string `json:"outcome,omitempty"`
}

type QueuedMessage struct {
	ID   uint64 `json:"id"`
	Text string `json:"text"`
}

type Approval struct {
	RequestID string          `json:"request_id"`
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

type ApprovalDecision struct {
	RequestID string `json:"request_id"`
	Approved  bool   `json:"approved"`
}

type Turn struct {
	ID       uint64  `json:"id"`
	Model    string  `json:"model"`
	Messages []Entry `json:"messages"`
	Stopped  bool    `json:"stopped"`
}

type ActiveTurn struct {
	Turn
	Phase          string    `json:"phase"`
	Round          int       `json:"round"`
	Approval       *Approval `json:"approval,omitempty"`
	Operation      *Approval `json:"operation,omitempty"`
	CapturePartial bool      `json:"capture_partial,omitempty"`
}

type Progress struct {
	TurnID  uint64 `json:"turn_id"`
	Round   int    `json:"round"`
	Attempt int32  `json:"attempt"`
	Text    string `json:"text"`
}

type State struct {
	RunID           string          `json:"run_id"`
	Employee        string          `json:"employee"`
	Model           string          `json:"model"`
	Active          *ActiveTurn     `json:"active,omitempty"`
	Queued          []QueuedMessage `json:"queued"`
	ArchivedThrough uint64          `json:"archived_through"`
}

type modelContext struct {
	Summary string `json:"summary"`
	Recent  []Turn `json:"recent"`
}

type ActionResult struct {
	Applied bool   `json:"applied"`
	Reason  string `json:"reason,omitempty"`
}

type SendResult struct {
	ActionResult
	MessageID uint64 `json:"message_id,omitempty"`
}

func ValidModel(model string) bool {
	return model == "fast" || model == "careful"
}

func ValidMessage(text string) bool {
	return len(text) <= MaxMessageBytes && strings.TrimSpace(text) != ""
}

func hashID(parts ...string) string {
	hash := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return hex.EncodeToString(hash[:])
}

func FlowID(employee string) string {
	return "travel-" + hashID(employee)
}

func clipped(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}
