package travel

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	compactThreshold = 30 // recent-window size that triggers a summary
	compactKeep      = 10 // recent messages kept after summarising
	maxRounds        = 6  // model rounds per answer
)

// StartInput starts the one conversation of an employee.
type StartInput struct {
	Employee string `json:"employee"`
}

type Empty struct{}
type CallIn struct {
	TurnID int64 `json:"turnId"`
	Round  int   `json:"round"`
}
type ModelResult struct {
	TurnID   int64  `json:"turnId"`
	Round    int    `json:"round"`
	Text     string `json:"text"`
	ToolName string `json:"toolName"`
	ToolArgs string `json:"toolArgs"`
}
type ToolIn struct {
	TurnID int64    `json:"turnId"`
	Call   ToolCall `json:"call"`
}
type ToolResult struct {
	TurnID  int64  `json:"turnId"`
	CallID  string `json:"callId"`
	Content string `json:"content"`
}
type ResolveIn struct {
	TurnID int64 `json:"turnId"`
}
type SummaryIn struct {
	Summary string `json:"summary"`
	Upto    int64  `json:"upto"`
}
type StopIn struct {
	TurnID int64 `json:"turnId"` // 0 = the current answer
}
type StopOut struct {
	Stopped bool  `json:"stopped"`
	TurnID  int64 `json:"turnId"`
}

// View is everything a reloaded screen needs besides history pages.
type View struct {
	Meta   Meta            `json:"meta"`
	Model  string          `json:"model"`
	Turn   Turn            `json:"turn"`
	Queued []QueuedMessage `json:"queued"`
}

func isWriteTool(name string) bool { return name == "book_flight" || name == "cancel_booking" }

func HistoryKey(seq int64) string { return fmt.Sprintf("%012d", seq) }

func fingerprint(name, args string) string {
	h := sha256.Sum256([]byte(name + "\n" + args))
	return hex.EncodeToString(h[:8])
}

// ---- conversation state helper ----

type conv struct {
	meta   Meta
	window []Message
	turn   Turn
}

func loadConv(ctx dex.Context) (*conv, error) {
	c := &conv{}
	var err error
	if c.meta, err = MetaAttr.Get(ctx); err != nil {
		return nil, err
	}
	if c.window, err = WindowAttr.Get(ctx); err != nil {
		return nil, err
	}
	if c.turn, err = TurnAttr.Get(ctx); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *conv) append(ctx dex.Context, m Message) (Message, error) {
	m.Seq = c.meta.NextSeq
	m.At = time.Now().UTC()
	c.meta.NextSeq++
	if err := HistoryMap.Set(ctx, HistoryKey(m.Seq), m); err != nil {
		return m, err
	}
	c.window = append(c.window, m)
	return m, nil
}

func (c *conv) save(ctx dex.Context) error {
	if err := MetaAttr.Set(ctx, c.meta); err != nil {
		return err
	}
	if err := WindowAttr.Set(ctx, c.window); err != nil {
		return err
	}
	return TurnAttr.Set(ctx, c.turn)
}

// current reports whether the step input still belongs to the live, un-stopped answer.
func (c *conv) current(turnID int64) bool {
	return c.turn.Active && c.turn.ID == turnID && !c.turn.StopRequested
}

// finish closes the answer and returns to waiting for the next message (or compaction).
func (c *conv) finish(ctx dex.Context) (*dex.StepDecision, error) {
	c.turn = Turn{ID: c.turn.ID}
	if err := c.save(ctx); err != nil {
		return nil, err
	}
	if len(c.window) > compactThreshold {
		return dex.GoTo(compact{}, Empty{}), nil
	}
	return dex.GoTo(awaitUserMessage{}, Empty{}), nil
}

func (c *conv) finishStopped(ctx dex.Context) (*dex.StepDecision, error) {
	if _, err := c.append(ctx, Message{Role: "assistant", Content: "Stopped.", Stopped: true}); err != nil {
		return nil, err
	}
	return c.finish(ctx)
}

// ---- Flow ----

var (
	MetaAttr   = dex.DefineAttribute[Meta]("conversation-meta")
	WindowAttr = dex.DefineAttribute[[]Message]("recent-window")
	TurnAttr   = dex.DefineAttribute[Turn]("turn-state")
	ModelAttr  = dex.DefineAttribute[string]("model-choice")
	HistoryMap = dex.DefineAttributeMap[Message]("history")
	Inbox      = dex.DefineChannel[QueuedMessage]("inbox")
	Decisions  = dex.DefineChannel[Decision]("approval-decisions")
	AnswerLive = dex.DefineStream[StreamEvent]("answer-live", 4<<20)
)

type TravelConversationFlow struct {
	dex.FlowDefaults
	svc *Services
}

func NewTravelConversationFlow(svc *Services) *TravelConversationFlow {
	return &TravelConversationFlow{svc: svc}
}

func (f *TravelConversationFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(initConversation{}),
		dex.DefineStep(awaitUserMessage{}),
		dex.DefineStep(callModel{svc: f.svc}),
		dex.DefineStep(commitModelResult{}),
		dex.DefineStep(awaitApproval{}),
		dex.DefineStep(runWriteTool{svc: f.svc}),
		dex.DefineStep(failWriteTool{}),
		dex.DefineStep(runReadTool{svc: f.svc}),
		dex.DefineStep(failReadTool{}),
		dex.DefineStep(commitToolResult{}),
		dex.DefineStep(resolveStoppedTurn{}),
		dex.DefineStep(failTurn{}),
		dex.DefineStep(compact{svc: f.svc}),
		dex.DefineStep(commitSummary{}),
		dex.DefineStep(skipCompaction{}),
	}
}

func (*TravelConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{MetaAttr, WindowAttr, TurnAttr, ModelAttr, HistoryMap},
		Channels:   []dex.ChannelDef{Inbox, Decisions},
		Streams:    []dex.StreamDef{AnswerLive},
	}
}

var turnLock = []dex.AttributeLock{dex.LockAttribute(TurnAttr)}

func (f *TravelConversationFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(f.SendMessage, nil),
		dex.DefineRPC(f.StopAnswer, &dex.RPCOptions{LockAttributes: turnLock}),
		dex.DefineRPC(f.DecideToolCall, nil),
		dex.DefineRPC(f.SetModel, nil),
		dex.DefineRPC(f.GetDexSummary, nil),
		dex.DefineRPC(f.GetDexDisplay, nil),
		dex.DefineRPC(f.GetConversationView, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{Inbox}}),
	}
}

// ---- RPCs ----

// SendMessage queues an employee message. The caller's request ID is the message ID, so a retry queues it once.
func (*TravelConversationFlow) SendMessage(ctx dex.Context, m QueuedMessage) (*dex.RPCResult[dex.None], error) {
	if strings.TrimSpace(m.Text) == "" {
		return nil, errors.New("empty message")
	}
	if err := Inbox.Publish(ctx, m); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// StopAnswer ends the current answer now. A booking or cancellation already approved keeps running.
func (*TravelConversationFlow) StopAnswer(ctx dex.Context, in StopIn) (*dex.RPCResult[StopOut], error) {
	turn, err := TurnAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !turn.Active || turn.StopRequested || (in.TurnID != 0 && in.TurnID != turn.ID) {
		return &dex.RPCResult[StopOut]{Output: StopOut{Stopped: false, TurnID: turn.ID}}, nil
	}
	turn.StopRequested = true
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return nil, err
	}
	res := &dex.RPCResult[StopOut]{
		Output:    StopOut{Stopped: true, TurnID: turn.ID},
		NextSteps: []dex.StepMovement{dex.MovementOf[ResolveIn](resolveStoppedTurn{}, ResolveIn{TurnID: turn.ID})},
	}
	// Only cancelable compute/wait steps. runWriteTool is never canceled.
	return res.CancelSteps(callModel{}, awaitApproval{}, runReadTool{}), nil
}

// DecideToolCall delivers the employee's approval or refusal of one exact request.
func (*TravelConversationFlow) DecideToolCall(ctx dex.Context, d Decision) (*dex.RPCResult[dex.None], error) {
	turn, err := TurnAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	if turn.Approval == nil || turn.Approval.Call.ID != d.CallID || turn.Approval.Call.Fingerprint != d.Fingerprint {
		return nil, errors.New("no matching approval is waiting")
	}
	if err := Decisions.Publish(ctx, d); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

// SetModel selects fast or careful. It applies from the next answer.
func (*TravelConversationFlow) SetModel(ctx dex.Context, model string) (*dex.RPCResult[dex.None], error) {
	if model != ModelFast && model != ModelCareful {
		return nil, fmt.Errorf("unknown model %q", model)
	}
	if err := ModelAttr.Set(ctx, model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*TravelConversationFlow) GetConversationView(ctx dex.Context, _ dex.None) (*dex.RPCResult[View], error) {
	var v View
	var err error
	if v.Meta, err = MetaAttr.Get(ctx); err != nil {
		return nil, err
	}
	if v.Turn, err = TurnAttr.Get(ctx); err != nil {
		return nil, err
	}
	if v.Model, err = ModelAttr.Get(ctx); err != nil {
		return nil, err
	}
	pending, err := Inbox.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	v.Queued = []QueuedMessage{}
	for _, p := range pending {
		v.Queued = append(v.Queued, p.Value)
	}
	return &dex.RPCResult[View]{Output: v}, nil
}

// Dex Web views are intentionally empty: the application's own screen uses GetConversationView and history reads.
func (*TravelConversationFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*TravelConversationFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// ---- Steps ----

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Creates the employee's conversation state and starts waiting for messages."
type initConversation struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (initConversation) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	if err := MetaAttr.Set(ctx, Meta{Employee: in.Employee, NextSeq: 1}); err != nil {
		return nil, err
	}
	if err := WindowAttr.Set(ctx, []Message{}); err != nil {
		return nil, err
	}
	if err := TurnAttr.Set(ctx, Turn{}); err != nil {
		return nil, err
	}
	if err := ModelAttr.Set(ctx, ModelFast); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitUserMessage{}, Empty{}), nil
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Waits for the next queued employee message and starts an answer for it."
type awaitUserMessage struct{ dex.StepDefaults }

func (awaitUserMessage) WaitFor(_ dex.Context, _ Empty) (*dex.Wait, error) {
	return dex.Until(Inbox.ForOne()), nil
}

func (awaitUserMessage) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (awaitUserMessage) Execute(ctx dex.Context, _ Empty) (*dex.StepDecision, error) {
	msgs, err := Inbox.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	model, err := ModelAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	um, err := c.append(ctx, Message{Role: "user", Content: msgs[0].Text})
	if err != nil {
		return nil, err
	}
	c.turn = Turn{Active: true, ID: um.Seq, Model: model}
	if err := c.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(callModel{}, CallIn{TurnID: um.Seq}), nil
}

func chatContext(c *conv) []chatMessage {
	sys := "You are a corporate travel assistant. Book or cancel only after the employee approves."
	if c.meta.Summary != "" {
		sys += "\nSummary of the earlier conversation: " + c.meta.Summary
	}
	out := []chatMessage{{Role: "system", Content: str(sys)}}
	for _, m := range c.window {
		cm := chatMessage{Role: m.Role, ToolCallID: m.ToolCallID}
		if m.Content != "" || len(m.ToolCalls) == 0 {
			cm.Content = str(m.Content)
		}
		for i, tc := range m.ToolCalls {
			t := chatToolCall{Index: i, ID: tc.ID, Type: "function"}
			t.Function.Name, t.Function.Arguments = tc.Name, tc.Arguments
			cm.ToolCalls = append(cm.ToolCalls, t)
		}
		out = append(out, cm)
	}
	return out
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Calls the selected language model with the summary and recent messages and streams the answer."
type callModel struct {
	dex.StepDefaultsNoWaitFor[CallIn]
	svc *Services
}

func (callModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 4, TotalDuration: 10 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure[CallIn](failTurn{}, nil),
	}
}

func (s callModel) Execute(ctx dex.Context, in CallIn) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.current(in.TurnID) || c.turn.Round != in.Round {
		return dex.DeadEnd(), nil
	}
	if err := AnswerLive.Write(ctx, StreamEvent{TurnID: in.TurnID, Round: in.Round, Reset: true}); err != nil {
		return nil, err
	}
	reply, err := s.svc.Chat(ctx, c.turn.Model, chatContext(c), true, func(d string) {
		_ = AnswerLive.Write(ctx, StreamEvent{TurnID: in.TurnID, Round: in.Round, Delta: d})
	})
	if err != nil {
		return nil, err
	}
	r := ModelResult{TurnID: in.TurnID, Round: in.Round, Text: reply.Text}
	if reply.Tool != nil {
		r.ToolName, r.ToolArgs = reply.Tool.Name, reply.Tool.Arguments
	}
	return dex.GoTo(commitModelResult{}, r), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Records the model's answer, or its tool request, and asks for approval before any booking or cancellation."
type commitModelResult struct {
	dex.StepDefaultsNoWaitFor[ModelResult]
}

func (commitModelResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitModelResult) Execute(ctx dex.Context, in ModelResult) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.current(in.TurnID) || c.turn.Round != in.Round {
		return dex.DeadEnd(), nil // stopped; resolveStoppedTurn closes the answer
	}
	if in.ToolName == "" {
		text := in.Text
		if text == "" {
			text = "(no answer)"
		}
		if _, err := c.append(ctx, Message{Role: "assistant", Content: text}); err != nil {
			return nil, err
		}
		return c.finish(ctx)
	}
	tc := ToolCall{ID: fmt.Sprintf("call-%d", c.meta.NextSeq), Name: in.ToolName, Arguments: in.ToolArgs,
		Fingerprint: fingerprint(in.ToolName, in.ToolArgs)}
	if _, err := c.append(ctx, Message{Role: "assistant", Content: in.Text, ToolCalls: []ToolCall{tc}}); err != nil {
		return nil, err
	}
	c.turn.Pending = &tc
	next := ToolIn{TurnID: in.TurnID, Call: tc}
	if isWriteTool(tc.Name) {
		c.turn.Approval = &Approval{Call: tc}
		if err := c.save(ctx); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitApproval{}, next), nil
	}
	if err := c.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(runReadTool{}, next), nil
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits for the employee to approve or decline the exact booking or cancellation request."
type awaitApproval struct{ dex.StepDefaults }

func (awaitApproval) WaitFor(_ dex.Context, _ ToolIn) (*dex.Wait, error) {
	return dex.Until(Decisions.ForOne()), nil
}

func (awaitApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (awaitApproval) Execute(ctx dex.Context, in ToolIn) (*dex.StepDecision, error) {
	ds, err := Decisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	d := ds[0]
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.current(in.TurnID) || c.turn.Approval == nil || c.turn.Approval.Call.ID != in.Call.ID {
		return dex.DeadEnd(), nil
	}
	if d.CallID != in.Call.ID || d.Fingerprint != in.Call.Fingerprint {
		return dex.GoTo(awaitApproval{}, in), nil // stale decision for another request: ignore, keep waiting
	}
	c.turn.Approval = nil
	if !d.Approved {
		c.turn.Pending = nil
		if _, err := c.append(ctx, Message{Role: "tool", ToolCallID: in.Call.ID,
			Content: "The employee declined this request. Nothing was changed."}); err != nil {
			return nil, err
		}
		c.turn.Round++
		if err := c.save(ctx); err != nil {
			return nil, err
		}
		return dex.GoTo(callModel{}, CallIn{TurnID: in.TurnID, Round: c.turn.Round}), nil
	}
	c.turn.InFlight = true // from here a Stop cannot cancel it
	if err := c.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(runWriteTool{}, in), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Books or cancels once approved, using a stable booking reference so repeats are one request."
type runWriteTool struct {
	dex.StepDefaultsNoWaitFor[ToolIn]
	svc *Services
}

func (runWriteTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumInterval: 20 * time.Second, MaximumAttempts: 8, TotalDuration: 10 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure[ToolIn](failWriteTool{}, nil),
	}
}

func writeReference(ctx dex.Context, callID string) string {
	return ctx.RunID() + "/" + callID
}

func (s runWriteTool) Execute(ctx dex.Context, in ToolIn) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	out, err := s.svc.RunWriteTool(ctx, in.Call.Name, in.Call.Arguments, writeReference(ctx, in.Call.ID), in.Call.ID, c.meta.Employee)
	var perm *PermanentError
	switch {
	case errors.As(err, &perm):
		out = "The request was rejected by the booking service: " + perm.Msg
	case err != nil:
		return nil, err // timeout etc.: retry with the same reference
	}
	return dex.GoTo(commitToolResult{}, ToolResult{TurnID: in.TurnID, CallID: in.Call.ID, Content: out}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Records that the booking service never confirmed the request, without repeating it."
type failWriteTool struct {
	dex.StepDefaultsNoWaitFor[ToolIn]
}

func (failWriteTool) Execute(ctx dex.Context, in ToolIn) (*dex.StepDecision, error) {
	msg := "The booking service did not confirm this request, so its outcome is unknown (reference " +
		writeReference(ctx, in.Call.ID) + "). Do not retry automatically; ask the employee to check."
	return dex.GoTo(commitToolResult{}, ToolResult{TurnID: in.TurnID, CallID: in.Call.ID, Content: msg}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Runs a read-only flight search or travel policy lookup."
type runReadTool struct {
	dex.StepDefaultsNoWaitFor[ToolIn]
	svc *Services
}

func (runReadTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 4, TotalDuration: 5 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure[ToolIn](failReadTool{}, nil),
	}
}

func (s runReadTool) Execute(ctx dex.Context, in ToolIn) (*dex.StepDecision, error) {
	out, err := s.svc.RunReadTool(ctx, in.Call.Name, in.Call.Arguments)
	var perm *PermanentError
	switch {
	case errors.As(err, &perm):
		out = "Tool error: " + perm.Msg
	case err != nil:
		return nil, err
	}
	return dex.GoTo(commitToolResult{}, ToolResult{TurnID: in.TurnID, CallID: in.Call.ID, Content: out}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Records that a read-only lookup failed so the model can answer without it."
type failReadTool struct {
	dex.StepDefaultsNoWaitFor[ToolIn]
}

func (failReadTool) Execute(_ dex.Context, in ToolIn) (*dex.StepDecision, error) {
	return dex.GoTo(commitToolResult{}, ToolResult{TurnID: in.TurnID, CallID: in.Call.ID, Content: "Tool error: the service is unavailable."}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Saves a tool result in the history and lets the model continue, or closes a stopped answer."
type commitToolResult struct {
	dex.StepDefaultsNoWaitFor[ToolResult]
}

func (commitToolResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitToolResult) Execute(ctx dex.Context, in ToolResult) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.turn.Active || c.turn.ID != in.TurnID || c.turn.Pending == nil || c.turn.Pending.ID != in.CallID {
		return dex.DeadEnd(), nil // repeat or superseded
	}
	if _, err := c.append(ctx, Message{Role: "tool", ToolCallID: in.CallID, Content: in.Content}); err != nil {
		return nil, err
	}
	c.turn.Pending, c.turn.InFlight = nil, false
	if c.turn.StopRequested {
		return c.finishStopped(ctx) // the result is kept; the answer ends
	}
	c.turn.Round++
	if c.turn.Round > maxRounds {
		if _, err := c.append(ctx, Message{Role: "assistant", Content: "I could not finish that request."}); err != nil {
			return nil, err
		}
		return c.finish(ctx)
	}
	if err := c.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(callModel{}, CallIn{TurnID: in.TurnID, Round: c.turn.Round}), nil
}

// dex:group group-id:stop group-label:"Stop and recovery"
// dex:explanation text:"Closes an answer the employee stopped, unless an approved booking is still running."
type resolveStoppedTurn struct {
	dex.StepDefaultsNoWaitFor[ResolveIn]
}

func (resolveStoppedTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (resolveStoppedTurn) Execute(ctx dex.Context, in ResolveIn) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.turn.Active || c.turn.ID != in.TurnID || !c.turn.StopRequested {
		return dex.DeadEnd(), nil
	}
	if c.turn.InFlight {
		return dex.DeadEnd(), nil // commitToolResult records the result and closes the answer
	}
	if c.turn.Pending != nil {
		if _, err := c.append(ctx, Message{Role: "tool", ToolCallID: c.turn.Pending.ID,
			Content: "Canceled by the employee before it ran."}); err != nil {
			return nil, err
		}
	}
	return c.finishStopped(ctx)
}

// dex:group group-id:stop group-label:"Stop and recovery"
// dex:explanation text:"Closes an answer with an apology when the model could not be reached."
type failTurn struct {
	dex.StepDefaultsNoWaitFor[CallIn]
}

func (failTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (failTurn) Execute(ctx dex.Context, in CallIn) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if !c.current(in.TurnID) {
		return dex.DeadEnd(), nil
	}
	if _, err := c.append(ctx, Message{Role: "assistant", Content: "Sorry, I could not produce an answer. Please try again."}); err != nil {
		return nil, err
	}
	return c.finish(ctx)
}

// dex:group group-id:summary group-label:"Summary"
// dex:explanation text:"Asks the model to summarize older messages so the model sees a summary plus recent messages."
type compact struct {
	dex.StepDefaultsNoWaitFor[Empty]
	svc *Services
}

func (compact) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 3, TotalDuration: 5 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure[Empty](skipCompaction{}, nil),
	}
}

func (s compact) Execute(ctx dex.Context, _ Empty) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	cut := len(c.window) - compactKeep
	for cut > 0 && c.window[cut].Role != "user" {
		cut--
	}
	if cut <= 0 {
		return dex.GoTo(awaitUserMessage{}, Empty{}), nil
	}
	var b strings.Builder
	b.WriteString("Summarize this conversation in a few sentences. Keep bookings, booking numbers, and preferences.\n")
	if c.meta.Summary != "" {
		b.WriteString("Earlier summary: " + c.meta.Summary + "\n")
	}
	for _, m := range c.window[:cut] {
		fmt.Fprintf(&b, "[%s] %s\n", m.Role, m.Content)
		for _, tc := range m.ToolCalls {
			fmt.Fprintf(&b, "[tool call] %s %s\n", tc.Name, tc.Arguments)
		}
	}
	model, err := ModelAttr.Get(ctx)
	if err != nil {
		return nil, err
	}
	reply, err := s.svc.Chat(ctx, model, []chatMessage{{Role: "user", Content: str(b.String())}}, false, nil)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(commitSummary{}, SummaryIn{Summary: reply.Text, Upto: c.window[cut-1].Seq}), nil
}

// dex:group group-id:summary group-label:"Summary"
// dex:explanation text:"Stores the new summary and drops the summarized messages from the model's recent window."
type commitSummary struct {
	dex.StepDefaultsNoWaitFor[SummaryIn]
}

func (commitSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: turnLock}
}

func (commitSummary) Execute(ctx dex.Context, in SummaryIn) (*dex.StepDecision, error) {
	c, err := loadConv(ctx)
	if err != nil {
		return nil, err
	}
	if in.Upto > c.meta.SummaryUpto {
		c.meta.Summary, c.meta.SummaryUpto = in.Summary, in.Upto
		kept := c.window[:0:0]
		for _, m := range c.window {
			if m.Seq > in.Upto {
				kept = append(kept, m)
			}
		}
		c.window = kept
		if err := c.save(ctx); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(awaitUserMessage{}, Empty{}), nil
}

// dex:group group-id:summary group-label:"Summary"
// dex:explanation text:"Continues without a new summary when summarizing failed; it is retried after a later answer."
type skipCompaction struct {
	dex.StepDefaultsNoWaitFor[Empty]
}

func (skipCompaction) Execute(_ dex.Context, _ Empty) (*dex.StepDecision, error) {
	return dex.GoTo(awaitUserMessage{}, Empty{}), nil
}

var _ = context.Background
