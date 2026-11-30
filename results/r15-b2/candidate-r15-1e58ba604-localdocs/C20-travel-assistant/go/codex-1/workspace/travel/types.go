package travel

import "encoding/json"

const (
	maxInbox     = 100
	maxUserBytes = 12 << 10
	maxTextBytes = 16 << 10
	maxToolBytes = 16 << 10
	maxRounds    = 5
	maxCalls     = 4
	recentTurns  = 6
)

type phase string

const (
	idle             phase = "idle"
	ready            phase = "ready"
	generating       phase = "generating"
	routing          phase = "routing_tool"
	awaitingApproval phase = "awaiting_approval"
	approved         phase = "approved"
	readingTool      phase = "reading_tool"
	effectRunning    phase = "effect_running"
	effectDraining   phase = "effect_draining"
	archiving        phase = "archiving"
	summarizing      phase = "summarizing"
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

type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	RequestID  string     `json:"request_id,omitempty"`
	ToolStatus string     `json:"tool_status,omitempty"`
}

type UserMessage struct {
	ID   int64  `json:"id"`
	Text string `json:"text"`
}

type Approval struct {
	RequestID string          `json:"request_id"`
	Reference string          `json:"reference"`
	TurnID    int64           `json:"turn_id"`
	Tool      string          `json:"tool"`
	Arguments json.RawMessage `json:"arguments"`
}

type turn struct {
	ID        int64      `json:"id"`
	Number    int64      `json:"number"`
	Model     string     `json:"model"`
	Messages  []Message  `json:"messages"`
	Round     int        `json:"round"`
	Calls     []ToolCall `json:"calls,omitempty"`
	CallIndex int        `json:"call_index"`
	Pending   *Approval  `json:"pending,omitempty"`
	Status    string     `json:"status,omitempty"`
}

type state struct {
	Employee       string        `json:"employee"`
	Model          string        `json:"model"`
	Phase          phase         `json:"phase"`
	NextID         int64         `json:"next_id"`
	Inbox          []UserMessage `json:"inbox,omitempty"`
	Active         *turn         `json:"active,omitempty"`
	ArchivedTurn   int64         `json:"archived_turn"`
	LastSequence   int64         `json:"last_sequence"`
	Summary        string        `json:"summary,omitempty"`
	SummaryThrough int64         `json:"summary_through"`
}

type Snapshot struct {
	Employee       string        `json:"employee"`
	NextModel      string        `json:"next_model"`
	Phase          phase         `json:"phase"`
	Waiting        []UserMessage `json:"waiting"`
	TurnID         int64         `json:"turn_id,omitempty"`
	ActiveModel    string        `json:"active_model,omitempty"`
	ModelRound     int           `json:"model_round,omitempty"`
	AnswerStatus   string        `json:"answer_status,omitempty"`
	ActiveMessages []Message     `json:"active_messages,omitempty"`
	Approval       *Approval     `json:"approval,omitempty"`
	InFlight       *Approval     `json:"in_flight,omitempty"`
	LastSequence   int64         `json:"last_sequence"`
	SummaryThrough int64         `json:"summary_through"`
}

type LiveAnswer struct {
	TurnID  int64  `json:"turn_id"`
	Round   int    `json:"round"`
	Attempt int32  `json:"attempt"`
	Model   string `json:"model"`
	Text    string `json:"text"`
}

type ActionReply struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
	TurnID   int64  `json:"turn_id,omitempty"`
}

type ApprovalInput struct {
	RequestID string `json:"request_id"`
	Approved  bool   `json:"approved"`
}

type HistoryQuery struct {
	Before int64 `json:"before"`
	Limit  int   `json:"limit"`
}

type SavedMessage struct {
	Sequence int64  `json:"sequence"`
	TurnID   int64  `json:"turn_id"`
	Model    string `json:"model"`
	Status   string `json:"status"`
	Message
}

type HistoryPage struct {
	Messages     []SavedMessage `json:"messages"`
	NextBefore   int64          `json:"next_before,omitempty"`
	LastSequence int64          `json:"last_sequence"`
}
