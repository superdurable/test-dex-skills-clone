package travel

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
)

const (
	maxUserBytes   = 8 << 10
	maxAnswerBytes = 4 << 10
	maxToolBytes   = 4 << 10
	maxToolCalls   = 3
	maxQueue       = 128
	maxRecentTurns = 6
	maxRecentBytes = 48 << 10
)

const (
	idle           = "idle"
	scheduled      = "queued"
	generating     = "generating"
	reading        = "reading_tool"
	awaiting       = "awaiting_approval"
	effectAdmitted = "approved_pending_start"
	effectRunning  = "applying_approved_request"
	effectSettling = "stopped_awaiting_result"
	archiving      = "saving_history"
)

type UserMessage struct {
	TurnID uint64 `json:"turn_id"`
	Text   string `json:"text"`
}

type ToolFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function ToolFunction `json:"function"`
}

type ChatMessage struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type Approval struct {
	RequestID string          `json:"request_id"`
	TurnID    uint64          `json:"turn_id"`
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
	Reference string          `json:"reference"`
}

type Message struct {
	Sequence uint64 `json:"sequence"`
	TurnID   uint64 `json:"turn_id"`
	ChatMessage
	Model   string    `json:"model,omitempty"`
	Event   string    `json:"event,omitempty"`
	Request *Approval `json:"request,omitempty"`
}

type turn struct {
	ID         uint64    `json:"id"`
	Model      string    `json:"model"`
	Generation int       `json:"generation"`
	Calls      int       `json:"calls"`
	Messages   []Message `json:"messages"`
	Request    *Approval `json:"request,omitempty"`
}

type conversation struct {
	Employee        string          `json:"employee"`
	Model           string          `json:"model"`
	Phase           string          `json:"phase"`
	NextTurn        uint64          `json:"next_turn"`
	Queue           []UserMessage   `json:"queue"`
	Turn            *turn           `json:"turn,omitempty"`
	ArchivedThrough uint64          `json:"archived_through"`
	Recent          [][]ChatMessage `json:"recent"`
	Summary         string          `json:"summary"`
}

type ActiveTurn struct {
	TurnID     uint64 `json:"turn_id"`
	Model      string `json:"model"`
	Generation int    `json:"generation"`
}

type Snapshot struct {
	Employee        string        `json:"employee"`
	FlowID          string        `json:"flow_id"`
	RunID           string        `json:"run_id"`
	Model           string        `json:"model"`
	Phase           string        `json:"phase"`
	Active          *ActiveTurn   `json:"active,omitempty"`
	PendingApproval *Approval     `json:"pending_approval,omitempty"`
	Queued          []UserMessage `json:"queued"`
	ArchivedThrough uint64        `json:"archived_through"`
	SavedThrough    uint64        `json:"saved_through"`
	CurrentMessages []Message     `json:"current_messages"`
}

type ApprovalDecision struct {
	RequestID string `json:"request_id"`
	Approve   *bool  `json:"approve"`
}

type ActionResult struct {
	Accepted bool   `json:"accepted"`
	TurnID   uint64 `json:"turn_id,omitempty"`
	Error    string `json:"error,omitempty"`
}

type Draft struct {
	TurnID     uint64 `json:"turn_id"`
	Generation int    `json:"generation"`
	Attempt    int32  `json:"attempt"`
	Text       string `json:"text"`
}

func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func FlowID(employee string) string { return "travel-" + digest(employee) }

func approvalFor(flowID, runID string, current *turn, call ToolCall) *Approval {
	key := digest(fmt.Sprintf("%s/%s/%d/%d", flowID, runID, current.ID, current.Calls))
	return &Approval{
		RequestID: "request-" + key,
		TurnID:    current.ID, Tool: call.Function.Name,
		Arguments: json.RawMessage(call.Function.Arguments),
		Reference: "travel-" + key,
	}
}

func (state *conversation) appendMessage(chat ChatMessage, event string, request *Approval) {
	current := state.Turn
	message := Message{
		Sequence: state.ArchivedThrough + uint64(len(current.Messages)) + 1,
		TurnID:   current.ID, ChatMessage: chat, Event: event, Request: request,
	}
	if chat.Role == "assistant" {
		message.Model = current.Model
	}
	current.Messages = append(current.Messages, message)
}

func (state *conversation) appendEvent(event, text string, request *Approval) {
	state.appendMessage(ChatMessage{Role: "event", Content: text}, event, request)
}

func (state *conversation) appendToolResult(content string) {
	call := state.Turn.Messages
	for index := len(call) - 1; index >= 0; index-- {
		if len(call[index].ToolCalls) > 0 {
			state.appendMessage(ChatMessage{
				Role: "tool", Content: content, ToolCallID: call[index].ToolCalls[0].ID,
			}, "", state.Turn.Request)
			return
		}
	}
}

func contextMessages(messages []Message) []ChatMessage {
	context := make([]ChatMessage, 0, len(messages))
	for _, message := range messages {
		if message.Role != "event" {
			context = append(context, message.ChatMessage)
		}
	}
	return context
}
