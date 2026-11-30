package travel

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// Model choices an employee can switch between.
const (
	ModelFast    = "fast"
	ModelCareful = "careful"
)

// Message roles and kinds stored in the durable history.
const (
	RoleUser      = "user"
	RoleAssistant = "assistant"
	RoleTool      = "tool"

	KindText       = "text"
	KindToolCall   = "tool_call"
	KindToolResult = "tool_result"
	KindStopped    = "stopped"
)

// Tool names.
const (
	ToolSearchFlights = "search_flights"
	ToolReadPolicy    = "read_policy"
	ToolBookFlight    = "book_flight"
	ToolCancelBooking = "cancel_booking"
)

// IsChargingTool reports whether a tool moves company money and needs approval.
func IsChargingTool(name string) bool {
	return name == ToolBookFlight || name == ToolCancelBooking
}

// Approval status values.
const (
	ApprovalPending   = "pending"   // waiting for the employee
	ApprovalApproved  = "approved"  // decided, effect not yet applied
	ApprovalRejected  = "rejected"  // employee declined; nothing ran
	ApprovalExecuted  = "executed"  // effect applied, result recorded
	ApprovalUnknown   = "unknown"   // effect outcome could not be confirmed
	ApprovalCancelled = "cancelled" // turn stopped before the effect started
)

// ToolCall is one model-requested tool invocation.
type ToolCall struct {
	ID   string            `json:"id"`
	Name string            `json:"name"`
	Args map[string]string `json:"args"`
}

// Message is one durable history entry. Seq is its position in the whole conversation.
type Message struct {
	Seq      int       `json:"seq"`
	TurnID   int       `json:"turnId"`
	Role     string    `json:"role"`
	Kind     string    `json:"kind"`
	Text     string    `json:"text"`
	ToolCall *ToolCall `json:"toolCall,omitempty"`
	// ClientMessageID is the id the employee's client gave a user message.
	ClientMessageID string `json:"clientMessageId,omitempty"`
}

// Chunk is one history page: ChunkSize consecutive messages, immutable once full.
type Chunk struct {
	Messages []Message `json:"messages"`
}

// Conversation is the small coordination record. Every Step and RPC that changes it
// (or the Approval) holds the same two locks, so changes are serialized.
type Conversation struct {
	NextSeq int `json:"nextSeq"` // number of messages stored so far
	TurnID  int `json:"turnId"`  // id of the latest turn, 0 before the first
	// Active is true from the moment a turn starts until its answer is recorded or stopped.
	Active bool `json:"active"`
	// Stopped is true when the employee pressed Stop during the active turn.
	Stopped bool `json:"stopped"`
	// Model is the model choice copied when the active turn started.
	Model string `json:"model"`
}

// ContextSummary replaces older history in the model context.
type ContextSummary struct {
	Text string `json:"text"`
	// UpToSeq: messages with Seq < UpToSeq are covered by Text.
	UpToSeq int `json:"upToSeq"`
}

// Approval is the request that waits for (or records) the employee's decision.
type Approval struct {
	ID          string   `json:"id"`
	TurnID      int      `json:"turnId"`
	Call        ToolCall `json:"call"`
	Description string   `json:"description"`
	// Digest binds a decision to this exact request.
	Digest string `json:"digest"`
	Status string `json:"status"`
	// Reference is the caller-chosen booking-service reference, set once the effect is allowed.
	Reference string `json:"reference,omitempty"`
}

// ApprovalDecision is published by the RespondToApproval RPC.
type ApprovalDecision struct {
	ApprovalID string `json:"approvalId"`
	Approve    bool   `json:"approve"`
}

// UserMessage is one queued employee message.
type UserMessage struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// StreamEvent is one live-answer event. Kinds: start, delta, end, stopped.
type StreamEvent struct {
	TurnID int    `json:"turnId"`
	Kind   string `json:"kind"`
	Text   string `json:"text,omitempty"`
}

// TurnRef is the input of every Step inside one answer.
type TurnRef struct {
	TurnID int    `json:"turnId"`
	Model  string `json:"model"`
	// Round counts model calls in this turn; it bounds tool loops.
	Round int `json:"round"`
}

// Cursor is the input of awaitUserMessage.
type Cursor struct {
	NextSeq int `json:"nextSeq"`
}

// AnswerDraft carries a finished answer to the Step that records it.
type AnswerDraft struct {
	Turn TurnRef `json:"turn"`
	Text string  `json:"text"`
}

// ToolRequest carries a model tool call to the Step that runs or approves it.
type ToolRequest struct {
	Turn TurnRef  `json:"turn"`
	Call ToolCall `json:"call"`
}

// WaitingApproval is the input of awaitApproval.
type WaitingApproval struct {
	Turn       TurnRef `json:"turn"`
	ApprovalID string  `json:"approvalId"`
}

// ApprovalOutcome is the input of applyApprovalDecision.
type ApprovalOutcome struct {
	Turn       TurnRef `json:"turn"`
	ApprovalID string  `json:"approvalId"`
	Approve    bool    `json:"approve"`
}

// CompactionRequest is the input of compactHistory.
type CompactionRequest struct {
	NextSeq int `json:"nextSeq"`
}

const (
	// ChunkSize is the number of messages in one history chunk.
	ChunkSize = 100
	// maxAppend is the most messages one Step appends.
	maxAppend = 3
	// RecentWindow is how many recent messages the model receives next to the summary.
	RecentWindow = 40
	// compactThreshold: summarize when this many messages are not yet summarized.
	compactThreshold = 60
	// compactKeep: messages at the end that stay raw after compaction.
	compactKeep = 20
	// compactMaxRange bounds one summarization call (and the chunks it loads).
	compactMaxRange = 100
	// maxToolRounds bounds model calls per answer.
	maxToolRounds = 6
	// maxMessageBytes bounds one employee message.
	maxMessageBytes = 8000
	// MaxStepAttempts is the Execute attempt budget of Steps that call services.
	MaxStepAttempts = 4
)

// ChunkKey is the AttributeMap instance holding message seq. Keys are fixed-width
// so they sort and can be paged by token.
func ChunkKey(seq int) string {
	if seq < 0 {
		seq = 0
	}
	return fmt.Sprintf("%012d", seq/ChunkSize*ChunkSize)
}

// PrevChunkKey returns the token of the page before key, or "" for the oldest page.
func PrevChunkKey(key string) string {
	var start int
	if _, err := fmt.Sscanf(key, "%d", &start); err != nil || start <= 0 {
		return ""
	}
	return ChunkKey(start - ChunkSize)
}

// ValidChunkKey reports whether key is a well-formed page token.
func ValidChunkKey(key string) bool {
	if len(key) != 12 {
		return false
	}
	var start int
	if _, err := fmt.Sscanf(key, "%d", &start); err != nil {
		return false
	}
	return start >= 0 && start%ChunkSize == 0 && ChunkKey(start) == key
}

// chunkKeysCovering returns the chunk keys that hold seqs in [from, to].
func chunkKeysCovering(from, to int) []string {
	if from < 0 {
		from = 0
	}
	var keys []string
	for start := from / ChunkSize * ChunkSize; start <= to; start += ChunkSize {
		keys = append(keys, ChunkKey(start))
	}
	return keys
}

// ApprovalDigest binds a decision to the exact tool and arguments of one approval.
func ApprovalDigest(approvalID string, call ToolCall) string {
	canonical, _ := json.Marshal(struct {
		ID   string            `json:"id"`
		Name string            `json:"name"`
		Args map[string]string `json:"args"` // encoding/json sorts map keys
	}{approvalID, call.Name, call.Args})
	sum := sha256.Sum256(canonical)
	return hex.EncodeToString(sum[:])
}

// BookingReference is the caller-chosen reference of the booking service. It derives only from
// durable identity, so every retry of the same approved request uses the same reference.
func BookingReference(flowID, approvalID string) string {
	sum := sha256.Sum256([]byte(flowID + "|" + approvalID))
	return "TRV-" + strings.ToUpper(hex.EncodeToString(sum[:6]))
}

// DescribeCall renders a call for the approval prompt.
func DescribeCall(call ToolCall) string {
	switch call.Name {
	case ToolBookFlight:
		return fmt.Sprintf("Book flight %s for %s and charge the company card", call.Args["flight_id"], call.Args["passenger"])
	case ToolCancelBooking:
		return fmt.Sprintf("Cancel booking %s and credit the company card", call.Args["booking_id"])
	}
	return call.Name
}

// FlowIDFor is the Flow ID of an employee's single conversation.
func FlowIDFor(employeeID string) string { return "travel-" + employeeID }
