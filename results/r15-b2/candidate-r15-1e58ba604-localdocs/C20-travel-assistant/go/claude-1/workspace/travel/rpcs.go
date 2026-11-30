package travel

import (
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	ModelFast    = "fast"
	ModelCareful = "careful"
)

type SendMessageInput struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

type SendMessageOutput struct {
	MessageID string `json:"messageId"`
}

// SendMessage queues a message. It never takes a lock, so it is accepted
// while an answer is being written; messages are answered in sending order.
func (*TravelAssistantFlow) SendMessage(ctx dex.Context, in SendMessageInput) (*dex.RPCResult[SendMessageOutput], error) {
	if strings.TrimSpace(in.Text) == "" || in.MessageID == "" {
		return nil, fmt.Errorf("messageId and text are required")
	}
	err := UserMessages.Publish(ctx, QueuedMessage{MessageID: in.MessageID, Text: in.Text, SentAt: time.Now().UTC()})
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[SendMessageOutput]{Output: SendMessageOutput{MessageID: in.MessageID}}, nil
}

type StopInput struct {
	TurnID string `json:"turnId,omitempty"` // empty: the current answer
}

type StopOutput struct {
	Stopped bool   `json:"stopped"` // false: no matching answer was active
	TurnID  string `json:"turnId,omitempty"`
}

// StopAnswer ends the current answer now. It cancels only the model call and
// read-only tool Steps. An approved booking or cancellation is never canceled.
func (*TravelAssistantFlow) StopAnswer(ctx dex.Context, in StopInput) (*dex.RPCResult[StopOutput], error) {
	conv, err := ConversationAttr.Get(ctx)
	if err != nil && !notFound(err) {
		return nil, err
	}
	t := &conv.Turn
	if !t.Active || (in.TurnID != "" && in.TurnID != t.ID) {
		return &dex.RPCResult[StopOutput]{Output: StopOutput{}}, nil
	}
	if t.StopRequested {
		return &dex.RPCResult[StopOutput]{Output: StopOutput{Stopped: true, TurnID: t.ID}}, nil
	}
	t.StopRequested = true
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	res := &dex.RPCResult[StopOutput]{
		Output:    StopOutput{Stopped: true, TurnID: t.ID},
		NextSteps: []dex.StepMovement{dex.MovementOf(ResolveStoppedTurn{}, TurnInput{TurnID: t.ID})},
	}
	return res.CancelSteps(CallModel{}, RunReadTool{}), nil
}

type DecideInput struct {
	CallID    string `json:"callId"`
	Arguments string `json:"arguments,omitempty"` // when set, must equal the request shown for approval
	Approve   bool   `json:"approve"`
}

type DecideOutput struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// DecideApproval approves or rejects exactly the pending request CallID.
// Under the conversation lock it marks the request decided, so a repeated or
// stale decision is refused and a booking or cancellation can start only once.
func (*TravelAssistantFlow) DecideApproval(ctx dex.Context, in DecideInput) (*dex.RPCResult[DecideOutput], error) {
	refuse := func(why string) (*dex.RPCResult[DecideOutput], error) {
		return &dex.RPCResult[DecideOutput]{Output: DecideOutput{Reason: why}}, nil
	}
	conv, err := ConversationAttr.Get(ctx)
	if err != nil {
		if notFound(err) {
			return refuse("no pending approval")
		}
		return nil, err
	}
	t := &conv.Turn
	o := t.Open
	if !t.Active || o == nil || !o.NeedsApproval || o.CallID != in.CallID {
		return refuse("no such pending approval")
	}
	if o.Decided || t.StopRequested {
		return refuse("already decided or stopped")
	}
	if in.Arguments != "" && !sameJSON(in.Arguments, o.Arguments) {
		return refuse("arguments differ from the pending request")
	}
	o.Decided = true
	var next dex.StepMovement
	if in.Approve {
		o.Admitted = true
		run := ToolRun{TurnID: t.ID, Call: o.ToolCall}
		if o.Name == "book_flight" {
			next = dex.MovementOf(BookFlight{}, run)
		} else {
			next = dex.MovementOf(CancelBooking{}, run)
		}
	} else {
		next = dex.MovementOf(CommitToolResult{}, CommitToolInput{
			TurnID: t.ID, CallID: o.CallID, Output: "The employee declined this request. Nothing was done.",
		})
	}
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	return &dex.RPCResult[DecideOutput]{Output: DecideOutput{Accepted: true}, NextSteps: []dex.StepMovement{next}}, nil
}

type SetModelInput struct {
	Model string `json:"model"`
}

// SetModel selects fast or careful; it applies from the next answer.
func (*TravelAssistantFlow) SetModel(ctx dex.Context, in SetModelInput) (*dex.RPCResult[SetModelInput], error) {
	if in.Model != ModelFast && in.Model != ModelCareful {
		return nil, fmt.Errorf("model must be %q or %q", ModelFast, ModelCareful)
	}
	if err := ModelChoiceAttr.Set(ctx, in.Model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SetModelInput]{Output: in}, nil
}

type PendingApproval struct {
	CallID    string `json:"callId"`
	Tool      string `json:"tool"`
	Arguments string `json:"arguments"`
}

type Snapshot struct {
	Employee        string           `json:"employee"`
	Status          string           `json:"status"` // idle, answering, awaiting-approval, stopping
	TurnID          string           `json:"turnId,omitempty"`
	TurnModel       string           `json:"turnModel,omitempty"`
	ModelChoice     string           `json:"modelChoice"` // applies from the next answer
	PendingApproval *PendingApproval `json:"pendingApproval,omitempty"`
	Queued          []QueuedMessage  `json:"queued"`
	TotalMessages   int64            `json:"totalMessages"`
	Summary         string           `json:"summary,omitempty"`
	Recent          []Message        `json:"recent"` // newest messages, oldest first
}

// GetSnapshot is read-only: everything a reloaded screen needs except older
// history pages and the live text of the answer in progress.
func (*TravelAssistantFlow) GetSnapshot(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	choice, err := ModelChoiceAttr.Get(ctx)
	if err != nil {
		if !notFound(err) {
			return nil, err
		}
		choice = ModelFast
	}
	snap := Snapshot{Employee: s.conv.Employee, Status: "idle", ModelChoice: choice,
		TotalMessages: s.conv.NextSeq, Summary: s.conv.Summary, Queued: []QueuedMessage{}}
	t := s.conv.Turn
	if t.Active {
		snap.TurnID, snap.TurnModel = t.ID, t.Model
		snap.Status = "answering"
		if t.StopRequested {
			snap.Status = "stopping"
		} else if o := t.Open; o != nil && o.NeedsApproval && !o.Decided {
			snap.Status = "awaiting-approval"
			snap.PendingApproval = &PendingApproval{CallID: o.CallID, Tool: o.Name, Arguments: o.Arguments}
		}
	}
	pending, err := UserMessages.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	for _, p := range pending {
		snap.Queued = append(snap.Queued, p.Value)
	}
	from := len(s.recent) - 30
	if from < 0 {
		from = 0
	}
	snap.Recent = s.recent[from:]
	return &dex.RPCResult[Snapshot]{Output: snap}, nil
}
