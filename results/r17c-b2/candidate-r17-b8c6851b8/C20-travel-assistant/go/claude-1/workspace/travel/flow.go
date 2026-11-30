package travel

import (
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// StartInput starts one employee's conversation.
type StartInput struct {
	Employee string `json:"employee"`
}

// TurnRef names the answer a Step works on (the Seq of the user message).
type TurnRef struct {
	Seq int64 `json:"seq"`
}

// ModelResult is what the model call produced.
type ModelResult struct {
	Seq    int64     `json:"seq"`
	Text   string    `json:"text"`
	Call   *ToolCall `json:"call,omitempty"`
	Failed bool      `json:"failed,omitempty"`
}

// ToolRun is one approved or read-only tool request to execute.
type ToolRun struct {
	Seq       int64  `json:"seq"`
	CallID    string `json:"callId"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// ToolOutcome is the result of a tool request.
type ToolOutcome struct {
	Seq      int64  `json:"seq"`
	CallID   string `json:"callId"`
	Name     string `json:"name"`
	Content  string `json:"content"`
	IsError  bool   `json:"isError,omitempty"`
	Mutation bool   `json:"mutation,omitempty"`
}

// SummaryUpdate folds old messages into the summary.
type SummaryUpdate struct {
	Text           string `json:"text"`
	CoveredThrough int64  `json:"coveredThrough"`
}

// ConversationFlow is the one durable conversation of an employee.
type ConversationFlow struct {
	dex.FlowDefaults
	svc *Services
}

// NewConversationFlow builds the Flow over the provided services.
func NewConversationFlow(svc *Services) *ConversationFlow { return &ConversationFlow{svc: svc} }

// FlowIDFor is the Flow ID of an employee's conversation.
func FlowIDFor(employee string) string { return "travel-" + employee }

func (f *ConversationFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(beginConversation{}),
		dex.DefineStep(waitForMessage{}),
		dex.DefineStep(callModel{svc: f.svc}),
		dex.DefineStep(modelFailed{}),
		dex.DefineStep(commitModelResult{}),
		dex.DefineStep(runReadTool{svc: f.svc}),
		dex.DefineStep(readToolFailed{}),
		dex.DefineStep(runMutation{svc: f.svc}),
		dex.DefineStep(mutationUnknown{}),
		dex.DefineStep(commitToolResult{}),
		dex.DefineStep(resolveStopped{}),
		dex.DefineStep(summarize{svc: f.svc}),
		dex.DefineStep(skipSummary{}),
		dex.DefineStep(commitSummary{}),
	}
}

func (*ConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{Employee, ModelPref, Turn, Meta, Messages, Recent, Summary},
		Channels:   []dex.ChannelDef{Inbox},
		Streams:    []dex.StreamDef{Answer},
	}
}

func (f *ConversationFlow) GetRPCs() []dex.RPCDef {
	turnLock := []dex.AttributeLock{dex.LockAttribute(Turn)}
	return []dex.RPCDef{
		dex.DefineRPC(f.SendMessage, nil),
		dex.DefineRPC(f.SetModel, nil),
		dex.DefineRPC(f.StopAnswer, &dex.RPCOptions{IsTransactional: true, LockAttributes: turnLock}),
		dex.DefineRPC(f.DecideApproval, &dex.RPCOptions{IsTransactional: true, LockAttributes: turnLock}),
		dex.DefineRPC(f.GetConversationState, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{Inbox}}),
	}
}

var turnLock = []dex.AttributeLock{dex.LockAttribute(Turn)}

// beginConversation records the employee and defaults.
type beginConversation struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (beginConversation) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	if err := Employee.Set(ctx, in.Employee); err != nil {
		return nil, err
	}
	if err := ModelPref.Set(ctx, ModelFast); err != nil {
		return nil, err
	}
	if err := Turn.Set(ctx, TurnState{}); err != nil {
		return nil, err
	}
	if err := Meta.Set(ctx, HistoryMeta{NextSeq: 1}); err != nil {
		return nil, err
	}
	return dex.GoTo(waitForMessage{}, nil), nil
}

// waitForMessage answers queued messages one at a time, in the order sent.
type waitForMessage struct {
	dex.StepDefaults
}

func (waitForMessage) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (waitForMessage) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(Inbox.ForOne()), nil
}

func (waitForMessage) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	msgs, err := Inbox.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(msgs) == 0 {
		return dex.GoTo(waitForMessage{}, nil), nil
	}
	um := msgs[0]
	model, err := getOr(ctx, ModelPref, ModelFast)
	if err != nil {
		return nil, err
	}
	stored, err := appendMessages(ctx, Message{Role: "user", Content: um.Text, At: um.SentAt})
	if err != nil {
		return nil, err
	}
	seq := stored[len(stored)-1].Seq
	if err := Turn.Set(ctx, TurnState{Seq: seq, Active: true, Model: model}); err != nil {
		return nil, err
	}
	return dex.GoTo(callModel{}, TurnRef{Seq: seq}), nil
}

// finishTurn closes the answer in the Turn state and picks the next Step.
func finishTurn(ctx dex.Context, t TurnState, window []Message) (*dex.StepDecision, error) {
	t.Active = false
	t.StopRequested = false
	t.Pending = nil
	if err := Turn.Set(ctx, t); err != nil {
		return nil, err
	}
	return afterTurn(window)
}

// commitModelResult saves the model's answer or its tool request.
type commitModelResult struct {
	dex.StepDefaultsNoWaitFor[ModelResult]
}

func (commitModelResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitModelResult) Execute(ctx dex.Context, in ModelResult) (*dex.StepDecision, error) {
	t, ok, err := currentTurn(ctx, in.Seq)
	if err != nil {
		return nil, err
	}
	if !ok || t.StopRequested {
		return dex.DeadEnd(), nil // a stop owns the end of this answer
	}
	if in.Call != nil && t.Round < maxToolRounds {
		t.Round++
		call := *in.Call
		call.ID = callID(in.Seq, t.Round)
		if _, err := appendMessages(ctx, Message{Role: "assistant", Content: in.Text, Model: t.Model, ToolCalls: []ToolCall{call}}); err != nil {
			return nil, err
		}
		p := &PendingCall{ID: call.ID, Name: call.Name, Arguments: call.Arguments, Mutation: isMutation(call.Name), Description: describe(call)}
		if p.Mutation {
			p.Status = "awaiting_approval"
			t.Pending = p
			if err := Turn.Set(ctx, t); err != nil {
				return nil, err
			}
			emit(ctx, AnswerEvent{Turn: in.Seq, Kind: "approval", Text: p.Description})
			return dex.DeadEnd(), nil // the approval RPC continues the answer
		}
		p.Status = "running"
		t.Pending = p
		if err := Turn.Set(ctx, t); err != nil {
			return nil, err
		}
		return dex.GoTo(runReadTool{}, ToolRun{Seq: in.Seq, CallID: call.ID, Name: call.Name, Arguments: call.Arguments}), nil
	}
	content := in.Text
	kind := ""
	if in.Failed || content == "" {
		content = "Sorry, I could not produce an answer. Please try again."
		kind = "notice"
	}
	window, err := appendMessages(ctx, Message{Role: "assistant", Kind: kind, Content: content, Model: t.Model})
	if err != nil {
		return nil, err
	}
	emit(ctx, AnswerEvent{Turn: in.Seq, Kind: "done"})
	return finishTurn(ctx, t, window)
}

// commitToolResult saves a tool result and continues, or reports a late result.
type commitToolResult struct {
	dex.StepDefaultsNoWaitFor[ToolOutcome]
}

func (commitToolResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitToolResult) Execute(ctx dex.Context, out ToolOutcome) (*dex.StepDecision, error) {
	t, ok, err := currentTurn(ctx, out.Seq)
	if err != nil {
		return nil, err
	}
	if !ok || t.Pending == nil || t.Pending.ID != out.CallID {
		if !out.Mutation {
			return dex.DeadEnd(), nil
		}
		// The answer was stopped while the request ran. Keep its result.
		if _, err := appendMessages(ctx, Message{Role: "assistant", Kind: "notice", Content: lateNotice(out)}); err != nil {
			return nil, err
		}
		emit(ctx, AnswerEvent{Turn: out.Seq, Kind: "notice", Text: lateNotice(out)})
		return dex.DeadEnd(), nil
	}
	if _, err := appendMessages(ctx, Message{Role: "tool", ToolCallID: out.CallID, Content: out.Content}); err != nil {
		return nil, err
	}
	t.Pending = nil
	if err := Turn.Set(ctx, t); err != nil {
		return nil, err
	}
	if t.StopRequested {
		return dex.GoTo(resolveStopped{}, TurnRef{Seq: out.Seq}), nil
	}
	return dex.GoTo(callModel{}, TurnRef{Seq: out.Seq}), nil
}

// resolveStopped ends a stopped answer.
type resolveStopped struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (resolveStopped) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (resolveStopped) Execute(ctx dex.Context, in TurnRef) (*dex.StepDecision, error) {
	t, ok, err := currentTurn(ctx, in.Seq)
	if err != nil {
		return nil, err
	}
	if !ok || !t.StopRequested {
		return dex.DeadEnd(), nil
	}
	var msgs []Message
	if p := t.Pending; p != nil {
		c := "Stopped by the employee before this request ran. It was not executed."
		if p.Mutation && p.Status == "running" {
			c = "Stopped by the employee, but this request had already started and will finish. Its result will be reported when known."
		}
		msgs = append(msgs, Message{Role: "tool", ToolCallID: p.ID, Content: c})
	}
	msgs = append(msgs, Message{Role: "assistant", Kind: "notice", Content: "Answer stopped by the employee.", Model: t.Model})
	window, err := appendMessages(ctx, msgs...)
	if err != nil {
		return nil, err
	}
	emit(ctx, AnswerEvent{Turn: in.Seq, Kind: "stopped"})
	return finishTurn(ctx, t, window)
}

// summarize compacts old messages into the summary.
type summarize struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	svc *Services
}

func (summarize) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 3 * time.Minute,
		HeartbeatTimeout:     3 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, BackoffCoefficient: 2, MaximumAttempts: 3, TotalDuration: 10 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(skipSummary{}, nil),
	}
}

func (s summarize) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	recent, err := getOr(ctx, Recent, nil)
	if err != nil {
		return nil, err
	}
	sum, err := getOr(ctx, Summary, SummaryState{})
	if err != nil {
		return nil, err
	}
	cut := len(recent) - recentKeep
	for cut < len(recent) && cut > 0 && recent[cut].Role == "tool" {
		cut++ // never separate a tool result from its request
	}
	if cut <= 0 || cut >= len(recent) {
		return dex.GoTo(waitForMessage{}, nil), nil
	}
	fold := recent[:cut]
	res, err := s.svc.Chat(ctx, ModelFast, []chatMessage{
		{Role: "system", Content: text("You compact the history of a corporate travel assistant conversation.")},
		{Role: "user", Content: text(summaryPrompt(sum.Text, fold))},
	}, false, nil)
	if err != nil {
		return nil, err
	}
	if res.Text == "" {
		return nil, errEmptySummary
	}
	return dex.GoTo(commitSummary{}, SummaryUpdate{Text: res.Text, CoveredThrough: fold[len(fold)-1].Seq}), nil
}

// skipSummary continues without compaction after the summary failed.
type skipSummary struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (skipSummary) Execute(_ dex.Context, _ dex.None) (*dex.StepDecision, error) {
	return dex.GoTo(waitForMessage{}, nil), nil
}

// commitSummary stores the summary and drops folded messages from the recent window.
type commitSummary struct {
	dex.StepDefaultsNoWaitFor[SummaryUpdate]
}

func (commitSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitSummary) Execute(ctx dex.Context, u SummaryUpdate) (*dex.StepDecision, error) {
	sum, err := getOr(ctx, Summary, SummaryState{})
	if err != nil {
		return nil, err
	}
	if u.CoveredThrough > sum.CoveredThrough {
		recent, err := getOr(ctx, Recent, nil)
		if err != nil {
			return nil, err
		}
		var keep []Message
		for _, m := range recent {
			if m.Seq > u.CoveredThrough {
				keep = append(keep, m)
			}
		}
		if err := Summary.Set(ctx, SummaryState{Text: u.Text, CoveredThrough: u.CoveredThrough}); err != nil {
			return nil, err
		}
		if err := Recent.Set(ctx, keep); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(waitForMessage{}, nil), nil
}
