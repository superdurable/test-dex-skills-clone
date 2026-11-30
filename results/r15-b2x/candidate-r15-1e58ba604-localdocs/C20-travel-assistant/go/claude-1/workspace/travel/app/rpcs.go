package app

import (
	"fmt"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

func (f *TravelConversationFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.SendMessage, nil),
		dex.DefineRPC(f.StopAnswer, &dex.RPCOptions{IsTransactional: true, LockAttributes: lockTurn}),
		dex.DefineRPC(f.DecideApproval, &dex.RPCOptions{IsTransactional: true, LockAttributes: lockTurn}),
		dex.DefineRPC(f.SetModel, nil),
		dex.DefineRPC(f.GetSnapshot, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{Inbox}}),
	}
}

type SendInput struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}
type SendOutput struct {
	ID string `json:"id"`
}

// SendMessage queues a message. It only appends to the FIFO inbox: it never waits for the
// current answer and takes no lock, so it works while the assistant is busy.
func (*TravelConversationFlow) SendMessage(ctx dex.Context, in SendInput) (*dex.RPCResult[SendOutput], error) {
	if in.Text == "" {
		return nil, fmt.Errorf("empty message")
	}
	if err := Inbox.Publish(ctx, UserMessage{ID: in.ID, Text: in.Text, SentAt: time.Now().UTC().Format(time.RFC3339Nano)}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SendOutput]{Output: SendOutput{ID: in.ID}}, nil
}

type StopOutput struct {
	Stopped bool  `json:"stopped"`
	Turn    int64 `json:"turn,omitempty"`
}

// StopAnswer ends the current answer now. It cancels only the Steps that have no external
// effect (model call, read tools, approval wait). An approved booking or cancellation that was
// already admitted keeps running; its result is kept.
func (f *TravelConversationFlow) StopAnswer(ctx dex.Context, _ dex.None) (*dex.RPCResult[StopOutput], error) {
	ts, err := TurnStateAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	if !ts.Active || ts.StopRequested {
		return &dex.RPCResult[StopOutput]{Output: StopOutput{Stopped: ts.Active, Turn: ts.Turn}}, nil
	}
	ts.StopRequested = true
	ts.Status = "stopping"
	if err := TurnStateAttr.Set(ctx, ts); err != nil {
		return nil, err
	}
	res := &dex.RPCResult[StopOutput]{
		Output:    StopOutput{Stopped: true, Turn: ts.Turn},
		NextSteps: []dex.StepMovement{dex.MovementOf(resolveStoppedTurn{d: f.d}, TurnRef{Turn: ts.Turn})},
	}
	return res.CancelSteps(callModel{}, runReadTool{}, awaitApproval{}), nil
}

type DecideInput struct {
	RequestID string `json:"requestId"`
	Approve   bool   `json:"approve"`
	// Hash must equal the hash shown with the pending request, so the employee approves
	// exactly what was displayed. Empty skips the check.
	Hash string `json:"hash,omitempty"`
}
type DecideOutput struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// DecideApproval records the employee's answer for exactly one pending request. A repeated or
// stale answer is refused, so one request can never be decided (and so never run) twice.
func (*TravelConversationFlow) DecideApproval(ctx dex.Context, in DecideInput) (*dex.RPCResult[DecideOutput], error) {
	ts, err := TurnStateAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	refuse := func(why string) (*dex.RPCResult[DecideOutput], error) {
		return &dex.RPCResult[DecideOutput]{Output: DecideOutput{Reason: why}}, nil
	}
	if !ts.Active || ts.StopRequested {
		return refuse("no active answer")
	}
	for i := range ts.Calls {
		c := &ts.Calls[i]
		if c.ID != in.RequestID {
			continue
		}
		if c.Status != callAwaiting {
			return refuse("request is not waiting for approval (status " + c.Status + ")")
		}
		if in.Hash != "" && in.Hash != c.Hash {
			return refuse("request changed")
		}
		c.Status = callDecided
		if err := TurnStateAttr.Set(ctx, ts); err != nil {
			return nil, err
		}
		if err := ApprovalDecisions.Publish(ctx, ApprovalDecision{RequestID: c.ID, Approve: in.Approve}); err != nil {
			return nil, err
		}
		return &dex.RPCResult[DecideOutput]{Output: DecideOutput{Accepted: true}}, nil
	}
	return refuse("unknown request")
}

type SetModelInput struct {
	Model string `json:"model"`
}

// SetModel changes the model for answers that have not started yet.
func (*TravelConversationFlow) SetModel(ctx dex.Context, in SetModelInput) (*dex.RPCResult[SetModelInput], error) {
	if in.Model != ModelFast && in.Model != ModelCareful {
		return nil, fmt.Errorf("model must be %q or %q", ModelFast, ModelCareful)
	}
	if err := ModelChoiceAttr.Set(ctx, in.Model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SetModelInput]{Output: in}, nil
}

type QueuedMessage struct {
	ID     string `json:"id"`
	Text   string `json:"text"`
	SentAt string `json:"sentAt"`
}

type PendingApproval struct {
	RequestID string `json:"requestId"`
	Tool      string `json:"tool"`
	Arguments string `json:"arguments"`
	Hash      string `json:"hash"`
	Status    string `json:"status"`
}

type Snapshot struct {
	Employee          string           `json:"employee"`
	Model             string           `json:"model"`
	Active            bool             `json:"active"`
	Turn              int64            `json:"turn,omitempty"`
	TurnModel         string           `json:"turnModel,omitempty"`
	Status            string           `json:"status"`
	StopRequested     bool             `json:"stopRequested,omitempty"`
	PendingApproval   *PendingApproval `json:"pendingApproval,omitempty"`
	Queued            []QueuedMessage  `json:"queued"`
	MessageCount      int64            `json:"messageCount"`
	SummarizedThrough int64            `json:"summarizedThrough"`
}

// GetSnapshot is read-only: one consistent view of the turn, the approval that waits and the
// messages still queued (pending Channel messages cannot be read any other way).
func (*TravelConversationFlow) GetSnapshot(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	model, err := ModelChoiceAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	if model == "" {
		model = ModelFast
	}
	pending, err := Inbox.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	s := Snapshot{
		Employee: employeeOf(ctx.FlowID()), Model: model, Active: ts.Active, Turn: ts.Turn, TurnModel: ts.Model,
		Status: ts.Status, StopRequested: ts.StopRequested, Queued: []QueuedMessage{},
		MessageCount: meta.NextSeq - 1, SummarizedThrough: meta.SummarizedThrough,
	}
	if s.Status == "" {
		s.Status = "idle"
	}
	for _, c := range ts.Calls {
		if c.Status == callAwaiting || c.Status == callDecided {
			s.PendingApproval = &PendingApproval{RequestID: c.ID, Tool: c.Name, Arguments: c.Arguments, Hash: c.Hash, Status: c.Status}
		}
	}
	for _, p := range pending {
		s.Queued = append(s.Queued, QueuedMessage{ID: p.Value.ID, Text: p.Value.Text, SentAt: p.Value.SentAt})
	}
	return &dex.RPCResult[Snapshot]{Output: s}, nil
}
