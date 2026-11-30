package travel

import (
	"errors"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// SendInput is a new employee message.
type SendInput struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// SendOutput confirms the message is stored in the inbox (not yet answered).
type SendOutput struct {
	ID string `json:"id"`
}

// SendMessage queues a message. Messages are answered in the order stored.
func (*ConversationFlow) SendMessage(ctx dex.Context, in SendInput) (*dex.RPCResult[SendOutput], error) {
	text := strings.TrimSpace(in.Text)
	if text == "" {
		return nil, errors.New("message is empty")
	}
	if len(text) > MaxMessageChars {
		return nil, errors.New("message is too long")
	}
	if err := Inbox.Publish(ctx, UserMessage{ID: in.ID, Text: text, SentAt: time.Now().UTC()}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SendOutput]{Output: SendOutput{ID: in.ID}}, nil
}

// ModelInput selects the model for answers that start later.
type ModelInput struct {
	Model string `json:"model"`
}

// SetModel switches between fast and careful; the current answer keeps its model.
func (*ConversationFlow) SetModel(ctx dex.Context, in ModelInput) (*dex.RPCResult[ModelInput], error) {
	if in.Model != ModelFast && in.Model != ModelCareful {
		return nil, errors.New("model must be fast or careful")
	}
	if err := ModelPref.Set(ctx, in.Model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[ModelInput]{Output: in}, nil
}

// StopInput optionally binds Stop to the answer the employee saw (Seq of its user message).
type StopInput struct {
	Turn int64 `json:"turn,omitempty"`
}

// StopOutput tells whether an answer was ended.
type StopOutput struct {
	Stopped bool   `json:"stopped"`
	Reason  string `json:"reason,omitempty"`
}

// StopAnswer ends the current answer now. A booking or cancellation that already started is not cancelled.
func (*ConversationFlow) StopAnswer(ctx dex.Context, in StopInput) (*dex.RPCResult[StopOutput], error) {
	t, err := getOr(ctx, Turn, TurnState{})
	if err != nil {
		return nil, err
	}
	if !t.Active || (in.Turn != 0 && in.Turn != t.Seq) {
		return &dex.RPCResult[StopOutput]{Output: StopOutput{Reason: "no such answer is in progress"}}, nil
	}
	if t.StopRequested {
		return &dex.RPCResult[StopOutput]{Output: StopOutput{Stopped: true}}, nil
	}
	t.StopRequested = true
	if err := Turn.Set(ctx, t); err != nil {
		return nil, err
	}
	res := &dex.RPCResult[StopOutput]{
		Output:    StopOutput{Stopped: true},
		NextSteps: []dex.StepMovement{dex.MovementOf(resolveStopped{}, TurnRef{Seq: t.Seq})},
	}
	// Only compute and read-only steps are cancelled; runMutation never is.
	return res.CancelSteps(callModel{}, runReadTool{}), nil
}

// ApprovalInput answers the approval request with this call ID.
type ApprovalInput struct {
	CallID  string `json:"callId"`
	Approve bool   `json:"approve"`
}

// ApprovalOutput tells whether the decision counted.
type ApprovalOutput struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// DecideApproval approves or declines the exact pending request. Only the first decision counts.
func (*ConversationFlow) DecideApproval(ctx dex.Context, in ApprovalInput) (*dex.RPCResult[ApprovalOutput], error) {
	t, err := getOr(ctx, Turn, TurnState{})
	if err != nil {
		return nil, err
	}
	p := t.Pending
	no := func(r string) (*dex.RPCResult[ApprovalOutput], error) {
		return &dex.RPCResult[ApprovalOutput]{Output: ApprovalOutput{Reason: r}}, nil
	}
	if !t.Active || t.StopRequested || p == nil || p.ID != in.CallID {
		return no("no such request is waiting for approval")
	}
	if p.Status != "awaiting_approval" {
		return no("this request was already decided")
	}
	run := ToolRun{Seq: t.Seq, CallID: p.ID, Name: p.Name, Arguments: p.Arguments}
	var next dex.StepMovement
	if in.Approve {
		p.Status = "running"
		next = dex.MovementOf(runMutation{}, run)
	} else {
		p.Status = "rejected"
		next = dex.MovementOf(commitToolResult{}, ToolOutcome{Seq: t.Seq, CallID: p.ID, Name: p.Name, Mutation: true,
			Content: "The employee declined this request. It was not executed."})
	}
	if err := Turn.Set(ctx, t); err != nil {
		return nil, err
	}
	return &dex.RPCResult[ApprovalOutput]{Output: ApprovalOutput{Accepted: true}, NextSteps: []dex.StepMovement{next}}, nil
}

// ApprovalView is the approval request shown to the employee.
type ApprovalView struct {
	CallID      string `json:"callId"`
	Tool        string `json:"tool"`
	Arguments   string `json:"arguments"`
	Description string `json:"description"`
}

// QueuedMessage is a sent message that is not yet answered.
type QueuedMessage struct {
	ID     string    `json:"id"`
	Text   string    `json:"text"`
	SentAt time.Time `json:"sentAt"`
}

// State is everything a reloaded screen needs.
type State struct {
	Employee        string          `json:"employee"`
	Model           string          `json:"model"` // used from the next answer
	Phase           string          `json:"phase"` // idle | answering | awaiting_approval | running_request | stopping
	Turn            int64           `json:"turn"`
	AnsweringModel  string          `json:"answeringModel,omitempty"`
	Approval        *ApprovalView   `json:"approval,omitempty"`
	Queued          []QueuedMessage `json:"queued"`
	Summary         string          `json:"summary,omitempty"`
	Recent          []Message       `json:"recent"` // newest messages the model also receives
	MessageCount    int64           `json:"messageCount"`
	SummarizedUntil int64           `json:"summarizedUntil"`
}

// GetConversationState is read-only.
func (*ConversationFlow) GetConversationState(ctx dex.Context, _ dex.None) (*dex.RPCResult[State], error) {
	emp, err := getOr(ctx, Employee, "")
	if err != nil {
		return nil, err
	}
	model, err := getOr(ctx, ModelPref, ModelFast)
	if err != nil {
		return nil, err
	}
	t, err := getOr(ctx, Turn, TurnState{})
	if err != nil {
		return nil, err
	}
	meta, err := getOr(ctx, Meta, HistoryMeta{NextSeq: 1})
	if err != nil {
		return nil, err
	}
	sum, err := getOr(ctx, Summary, SummaryState{})
	if err != nil {
		return nil, err
	}
	recent, err := getOr(ctx, Recent, nil)
	if err != nil {
		return nil, err
	}
	pending, err := Inbox.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	s := State{Employee: emp, Model: model, Phase: "idle", Turn: t.Seq, Queued: []QueuedMessage{},
		Summary: sum.Text, SummarizedUntil: sum.CoveredThrough, MessageCount: meta.NextSeq - 1}
	if len(recent) > 20 {
		recent = recent[len(recent)-20:]
	}
	s.Recent = recent
	for _, m := range pending {
		s.Queued = append(s.Queued, QueuedMessage{ID: m.Value.ID, Text: m.Value.Text, SentAt: m.Value.SentAt})
	}
	if t.Active {
		s.AnsweringModel = t.Model
		s.Phase = "answering"
		if p := t.Pending; p != nil {
			switch p.Status {
			case "awaiting_approval":
				s.Phase = "awaiting_approval"
				s.Approval = &ApprovalView{CallID: p.ID, Tool: p.Name, Arguments: p.Arguments, Description: p.Description}
			case "running":
				if p.Mutation {
					s.Phase = "running_request"
				}
			}
		}
		if t.StopRequested {
			s.Phase = "stopping"
		}
	}
	return &dex.RPCResult[State]{Output: s}, nil
}
