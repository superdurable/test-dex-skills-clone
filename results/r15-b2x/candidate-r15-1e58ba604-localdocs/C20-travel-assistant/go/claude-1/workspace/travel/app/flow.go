package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Config tunes the conversation.
type Config struct {
	// SummaryThreshold: summarize once this many saved messages before the latest turn are
	// not yet covered by the summary.
	SummaryThreshold int64
}

type deps struct {
	svc    *Services
	client func() *dex.Client
	cfg    Config
}

// TravelConversationFlow is one employee's conversation. One run lives for years: history is
// kept in Attributes (one map instance per message), never in the Flow's event history.
type TravelConversationFlow struct {
	dex.FlowDefaults
	d *deps
}

func NewTravelConversationFlow(svc *Services, client func() *dex.Client, cfg Config) *TravelConversationFlow {
	if cfg.SummaryThreshold <= 0 {
		cfg.SummaryThreshold = 30
	}
	return &TravelConversationFlow{d: &deps{svc: svc, client: client, cfg: cfg}}
}

func (f *TravelConversationFlow) GetSteps() []dex.StepDef {
	d := f.d
	return []dex.StepDef{
		dex.DefineStartStep(awaitMessage{d: d}),
		dex.DefineStep(callModel{d: d}),
		dex.DefineStep(commitModelResult{d: d}),
		dex.DefineStep(runReadTool{d: d}),
		dex.DefineStep(awaitApproval{d: d}),
		dex.DefineStep(executeWriteTool{d: d}),
		dex.DefineStep(commitToolResult{d: d}),
		dex.DefineStep(recordToolFailure{d: d}),
		dex.DefineStep(resolveStoppedTurn{d: d}),
		dex.DefineStep(failTurn{d: d}),
		dex.DefineStep(summarize{d: d}),
		dex.DefineStep(commitSummary{d: d}),
		dex.DefineStep(skipSummary{d: d}),
	}
}

func (*TravelConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{MetaAttr, TurnStateAttr, ModelChoiceAttr, Messages},
		Channels:   []dex.ChannelDef{Inbox, ApprovalDecisions},
		Streams:    []dex.StreamDef{Answer},
	}
}

var lockTurn = []dex.AttributeLock{dex.LockAttribute(TurnStateAttr)}

// ---------------------------------------------------------------- state helpers

func loadState(ctx dex.Context) (TurnState, ConversationMeta, error) {
	ts, err := TurnStateAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return ts, ConversationMeta{}, err
	}
	meta, err := MetaAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return ts, meta, err
	}
	if meta.NextSeq == 0 {
		meta.NextSeq = 1
	}
	return ts, meta, nil
}

func saveState(ctx dex.Context, ts *TurnState, meta *ConversationMeta) error {
	if err := TurnStateAttr.Set(ctx, *ts); err != nil {
		return err
	}
	return MetaAttr.Set(ctx, *meta)
}

func (m *ConversationMeta) append(ctx dex.Context, msg Message) (int64, error) {
	msg.Seq = m.NextSeq
	msg.At = time.Now().UTC().Format(time.RFC3339Nano)
	if err := Messages.Set(ctx, msgKey(msg.Seq), msg); err != nil {
		return 0, err
	}
	m.NextSeq++
	return msg.Seq, nil
}

func argHash(c ToolCall) string {
	h := sha256.Sum256([]byte(c.Name + "\x00" + c.Arguments))
	return hex.EncodeToString(h[:8])
}

func employeeOf(flowID string) string { return strings.TrimPrefix(flowID, flowPrefix) }

func (d *deps) readRange(ctx context.Context, flowID string, lo, hi int64) ([]Message, error) {
	return readMessages(ctx, d.client(), flowID, lo, hi)
}

func readMessages(ctx context.Context, c *dex.Client, flowID string, lo, hi int64) ([]Message, error) {
	var out []Message
	for start := lo; start <= hi; start += 100 {
		end := min(start+99, hi)
		vals := make([]Message, end-start+1)
		reads := make([]dex.AttributeRead, 0, len(vals))
		for i := range vals {
			reads = append(reads, dex.ReadAttributeMapInstance(Messages, msgKey(start+int64(i)), &vals[i]))
		}
		res, err := c.GetAttributes(ctx, flowID, reads...)
		if err != nil {
			return nil, err
		}
		for i := range vals {
			if res.IsMapInstanceSet(Messages, msgKey(start+int64(i))) {
				out = append(out, vals[i])
			}
		}
	}
	return out, nil
}

// toLLM turns saved messages into model input. Notices are for the employee only.
func toLLM(summary string, msgs []Message) []llmMessage {
	out := []llmMessage{textMsg("system", "You are a corporate travel assistant. Book or cancel only what the employee asked; the employee approves each booking and cancellation.")}
	if summary != "" {
		out = append(out, textMsg("system", "Summary of the earlier conversation: "+summary))
	}
	for _, m := range msgs {
		switch m.Role {
		case roleUser:
			out = append(out, textMsg("user", m.Content))
		case roleAssistant:
			lm := llmMessage{Role: "assistant"}
			if m.Content != "" {
				c := m.Content
				lm.Content = &c
			}
			for _, tc := range m.ToolCalls {
				x := llmToolCall{ID: tc.ID, Type: "function"}
				x.Function.Name, x.Function.Arguments = tc.Name, tc.Arguments
				lm.ToolCalls = append(lm.ToolCalls, x)
			}
			out = append(out, lm)
		case roleTool:
			lm := textMsg("tool", m.Content)
			lm.ToolCallID = m.ToolCallID
			out = append(out, lm)
		}
	}
	return out
}

// ---------------------------------------------------------------- turn start

type awaitMessage struct {
	dex.StepDefaults
	d *deps
}

func (awaitMessage) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

// WaitFor returns when the oldest queued message is available: the Channel is FIFO, so messages
// are answered in the order they were sent, one turn at a time.
func (awaitMessage) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(Inbox.ForOne()), nil
}

func (s awaitMessage) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	got, err := Inbox.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(got) == 0 {
		return dex.GoTo(awaitMessage{d: s.d}, nil), nil
	}
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	// The model chosen now applies to this whole answer; a later switch applies to the next one.
	model, err := ModelChoiceAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	if model != ModelCareful {
		model = ModelFast
	}
	seq, err := meta.append(ctx, Message{Role: roleUser, Content: got[0].Text})
	if err != nil {
		return nil, err
	}
	ts = TurnState{Active: true, Turn: seq, Model: model, Status: "thinking"}
	if err := saveState(ctx, &ts, &meta); err != nil {
		return nil, err
	}
	return dex.GoTo(callModel{d: s.d}, TurnRef{Turn: seq}), nil
}

type TurnRef struct {
	Turn int64 `json:"turn"`
}

// ---------------------------------------------------------------- model call

type callModel struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	d *deps
}

func (callModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, MaximumInterval: 30 * time.Second, MaximumAttempts: 5},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(failTurn{}, nil),
	}
}

type ModelResult struct {
	Turn  int64      `json:"turn"`
	Text  string     `json:"text"`
	Calls []ToolCall `json:"calls,omitempty"`
}

// Execute holds no turn-state lock, so Stop can always be admitted while the model talks.
// It has no external effect besides the model request; it is safe to repeat and to cancel.
func (s callModel) Execute(ctx dex.Context, in TurnRef) (*dex.StepDecision, error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != in.Turn || ts.StopRequested {
		return dex.DeadEnd(), nil
	}
	msgs, err := s.d.readRange(ctx, ctx.FlowID(), meta.SummarizedThrough+1, meta.NextSeq-1)
	if err != nil {
		return nil, err
	}
	attempt := ctx.Attempt()
	text, calls, err := s.d.svc.Chat(ctx, ts.Model, toLLM(meta.Summary, msgs), true, func(delta string) error {
		return Answer.Write(ctx, AnswerDelta{Turn: in.Turn, Attempt: attempt, Text: delta})
	})
	if err != nil {
		return nil, err
	}
	if err := Answer.Write(ctx, AnswerDelta{Turn: in.Turn, Attempt: attempt, Done: true}); err != nil {
		return nil, err
	}
	return dex.GoTo(commitModelResult{d: s.d}, ModelResult{Turn: in.Turn, Text: text, Calls: calls}), nil
}

type commitModelResult struct {
	dex.StepDefaultsNoWaitFor[ModelResult]
	d *deps
}

func (commitModelResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s commitModelResult) Execute(ctx dex.Context, in ModelResult) (*dex.StepDecision, error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != in.Turn {
		return dex.DeadEnd(), nil
	}
	if ts.StopRequested {
		return s.d.resolveStopped(ctx, &ts, &meta) // the stopped answer is dropped
	}
	msg := Message{Role: roleAssistant, Content: in.Text, Turn: in.Turn}
	ts.Calls = nil
	for i, c := range in.Calls {
		c.ID = fmt.Sprintf("%s.t%d.i%d.c%d", ctx.FlowID(), in.Turn, ts.Iterations, i)
		msg.ToolCalls = append(msg.ToolCalls, c)
		ts.Calls = append(ts.Calls, CallState{ToolCall: c, Status: callPlanned})
	}
	if _, err := meta.append(ctx, msg); err != nil {
		return nil, err
	}
	if len(in.Calls) == 0 {
		return s.d.finishTurn(ctx, &ts, &meta)
	}
	return s.d.advance(ctx, &ts, &meta)
}

// advance picks the next step of a turn. The caller holds the turn-state lock.
func (d *deps) advance(ctx dex.Context, ts *TurnState, meta *ConversationMeta) (*dex.StepDecision, error) {
	if ts.StopRequested {
		return d.resolveStopped(ctx, ts, meta)
	}
	for i := range ts.Calls {
		c := &ts.Calls[i]
		if c.Status != callPlanned {
			if c.Status == callDone || c.Status == callCanceled {
				continue
			}
			if err := saveState(ctx, ts, meta); err != nil { // in progress elsewhere
				return nil, err
			}
			return dex.DeadEnd(), nil
		}
		if !isWriteTool(c.Name) {
			ts.Status = "running_tool"
			if err := saveState(ctx, ts, meta); err != nil {
				return nil, err
			}
			return dex.GoTo(runReadTool{d: d}, ToolRun{Turn: ts.Turn, CallID: c.ID, Name: c.Name, Arguments: c.Arguments}), nil
		}
		if msg := validateWrite(c.ToolCall); msg != "" {
			if err := finishCall(ctx, meta, ts.Turn, c, callDone, msg); err != nil {
				return nil, err
			}
			continue
		}
		c.Status, c.Hash = callAwaiting, argHash(c.ToolCall)
		ts.Status = "awaiting_approval"
		if err := saveState(ctx, ts, meta); err != nil {
			return nil, err
		}
		return dex.GoTo(awaitApproval{d: d}, ApprovalRef{Turn: ts.Turn, CallID: c.ID}), nil
	}
	ts.Calls = nil
	ts.Iterations++
	if ts.Iterations >= maxToolIterations {
		if _, err := meta.append(ctx, Message{Role: roleNotice, Content: "Stopped after too many tool steps.", Turn: ts.Turn}); err != nil {
			return nil, err
		}
		return d.finishTurn(ctx, ts, meta)
	}
	ts.Status = "thinking"
	if err := saveState(ctx, ts, meta); err != nil {
		return nil, err
	}
	return dex.GoTo(callModel{d: d}, TurnRef{Turn: ts.Turn}), nil
}

func validateWrite(c ToolCall) string {
	var a map[string]any
	if err := json.Unmarshal([]byte(c.Arguments), &a); err != nil {
		return "error: invalid tool arguments"
	}
	key := map[string]string{"book_flight": "flight_number", "cancel_booking": "booking_number"}[c.Name]
	if v, _ := a[key].(string); v == "" {
		return "error: missing " + key
	}
	return ""
}

func finishCall(ctx dex.Context, meta *ConversationMeta, turn int64, c *CallState, status, content string) error {
	c.Status = status
	_, err := meta.append(ctx, Message{Role: roleTool, ToolCallID: c.ID, ToolName: c.Name, Content: content, Turn: turn})
	return err
}

// finishTurn closes the answer and routes to summarization or the next message.
func (d *deps) finishTurn(ctx dex.Context, ts *TurnState, meta *ConversationMeta) (*dex.StepDecision, error) {
	turn := ts.Turn
	*ts = TurnState{Status: "idle"}
	if err := saveState(ctx, ts, meta); err != nil {
		return nil, err
	}
	if cut := turn - 1; cut-meta.SummarizedThrough >= d.cfg.SummaryThreshold {
		return dex.GoTo(summarize{d: d}, SummarizeRef{Through: cut}), nil
	}
	return dex.GoTo(awaitMessage{d: d}, nil), nil
}

// resolveStopped ends a stopped turn. It is idempotent and shared by every Step that can see a
// stop request. A write that was admitted keeps running and its result is kept; the Step that
// commits it calls this again once no call is in flight.
func (d *deps) resolveStopped(ctx dex.Context, ts *TurnState, meta *ConversationMeta) (*dex.StepDecision, error) {
	for _, c := range ts.Calls {
		if c.Status == callAdmitted {
			return dex.DeadEnd(), nil
		}
	}
	for i := range ts.Calls {
		c := &ts.Calls[i]
		if c.Status == callPlanned || c.Status == callAwaiting || c.Status == callDecided {
			if err := finishCall(ctx, meta, ts.Turn, c, callCanceled, "Canceled: the employee stopped this answer before this request ran."); err != nil {
				return nil, err
			}
		}
	}
	if _, err := meta.append(ctx, Message{Role: roleNotice, Content: "Stopped by the employee.", Turn: ts.Turn}); err != nil {
		return nil, err
	}
	return d.finishTurn(ctx, ts, meta)
}

// ---------------------------------------------------------------- stop / failure

type resolveStoppedTurn struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	d *deps
}

func (resolveStoppedTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s resolveStoppedTurn) Execute(ctx dex.Context, in TurnRef) (*dex.StepDecision, error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != in.Turn {
		return dex.DeadEnd(), nil
	}
	return s.d.resolveStopped(ctx, &ts, &meta)
}

type failTurn struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	d *deps
}

func (failTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s failTurn) Execute(ctx dex.Context, in TurnRef) (*dex.StepDecision, error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != in.Turn {
		return dex.DeadEnd(), nil
	}
	if _, err := meta.append(ctx, Message{Role: roleNotice, Content: "The assistant could not answer (model unavailable). Please send your message again.", Turn: in.Turn}); err != nil {
		return nil, err
	}
	return s.d.finishTurn(ctx, &ts, &meta)
}

// ---------------------------------------------------------------- read tools

type ToolRun struct {
	Turn      int64  `json:"turn"`
	CallID    string `json:"callId"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type ToolResult struct {
	Turn    int64  `json:"turn"`
	CallID  string `json:"callId"`
	Content string `json:"content"`
}

type runReadTool struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	d *deps
}

func (runReadTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: 10 * time.Second, MaximumAttempts: 4},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordToolFailure{}, nil),
	}
}

func (s runReadTool) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	out, err := s.d.svc.RunReadTool(ctx, in.Name, in.Arguments)
	var perm *PermanentError
	if errors.As(err, &perm) {
		out, err = "error: "+perm.Msg, nil
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(commitToolResult{d: s.d}, ToolResult{Turn: in.Turn, CallID: in.CallID, Content: out}), nil
}

// ---------------------------------------------------------------- approval

type ApprovalRef struct {
	Turn   int64  `json:"turn"`
	CallID string `json:"callId"`
}

type awaitApproval struct {
	dex.StepDefaults
	d *deps
}

func (awaitApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

// WaitFor has no timer: the employee may answer after days. Stop cancels this Step.
func (awaitApproval) WaitFor(_ dex.Context, _ ApprovalRef) (*dex.Wait, error) {
	return dex.Until(ApprovalDecisions.ForOne()), nil
}

func (s awaitApproval) Execute(ctx dex.Context, in ApprovalRef) (*dex.StepDecision, error) {
	got, err := ApprovalDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != in.Turn {
		return dex.DeadEnd(), nil
	}
	if ts.StopRequested {
		return s.d.resolveStopped(ctx, &ts, &meta)
	}
	var c *CallState
	for i := range ts.Calls {
		if ts.Calls[i].ID == in.CallID {
			c = &ts.Calls[i]
		}
	}
	if c == nil || len(got) == 0 || got[0].RequestID != in.CallID || c.Status != callDecided {
		// A stale decision (e.g. returned by a canceled wait): ignore it and keep waiting.
		return dex.GoTo(awaitApproval{d: s.d}, in), nil
	}
	if !got[0].Approve {
		if err := finishCall(ctx, &meta, ts.Turn, c, callDone, "The employee declined this request. It was not executed."); err != nil {
			return nil, err
		}
		return s.d.advance(ctx, &ts, &meta)
	}
	// Admission: from this commit the call is in flight and will run exactly once.
	c.Status, c.Approved = callAdmitted, true
	ts.Status = "executing"
	if err := saveState(ctx, &ts, &meta); err != nil {
		return nil, err
	}
	return dex.GoTo(executeWriteTool{d: s.d}, ToolRun{Turn: ts.Turn, CallID: c.ID, Name: c.Name, Arguments: c.Arguments}), nil
}

// ---------------------------------------------------------------- write tools

type executeWriteTool struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	d *deps
}

// Not canceled by Stop. It keeps no lock that an RPC needs. The reference is the call's own
// request ID, so every retry, overlap or timeout-after-apply is one booking at the provider.
func (executeWriteTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 40 * time.Second,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: 20 * time.Second, TotalDuration: 30 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(recordToolFailure{}, nil),
	}
}

func (s executeWriteTool) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	out, err := s.d.svc.RunWriteTool(ctx, in.Name, in.Arguments, in.CallID, employeeOf(ctx.FlowID()))
	var perm *PermanentError
	if errors.As(err, &perm) {
		out, err = "error: "+perm.Msg, nil // the provider refused it; nothing was applied
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(commitToolResult{d: s.d}, ToolResult{Turn: in.Turn, CallID: in.CallID, Content: out}), nil
}

type recordToolFailure struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	d *deps
}

func (recordToolFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s recordToolFailure) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	content := "error: the tool could not be completed."
	if isWriteTool(in.Name) {
		content = "The outcome of this request could not be confirmed (reference " + in.CallID + "). It may or may not have been applied; do not repeat it without checking."
	}
	return s.d.applyToolResult(ctx, in.Turn, in.CallID, content)
}

type commitToolResult struct {
	dex.StepDefaultsNoWaitFor[ToolResult]
	d *deps
}

func (commitToolResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s commitToolResult) Execute(ctx dex.Context, in ToolResult) (*dex.StepDecision, error) {
	return s.d.applyToolResult(ctx, in.Turn, in.CallID, in.Content)
}

// applyToolResult records a tool result. An admitted write is always recorded, even after Stop.
func (d *deps) applyToolResult(ctx dex.Context, turn int64, callID, content string) (*dex.StepDecision, error) {
	ts, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !ts.Active || ts.Turn != turn {
		return dex.DeadEnd(), nil
	}
	var c *CallState
	for i := range ts.Calls {
		if ts.Calls[i].ID == callID {
			c = &ts.Calls[i]
		}
	}
	if c == nil || c.Status == callDone || c.Status == callCanceled {
		return dex.DeadEnd(), nil // already recorded or canceled
	}
	if err := finishCall(ctx, &meta, turn, c, callDone, content); err != nil {
		return nil, err
	}
	return d.advance(ctx, &ts, &meta)
}

// ---------------------------------------------------------------- summarization

type SummarizeRef struct {
	Through int64 `json:"through"`
}

type SummaryResult struct {
	Through int64  `json:"through"`
	Summary string `json:"summary"`
}

type summarize struct {
	dex.StepDefaultsNoWaitFor[SummarizeRef]
	d *deps
}

func (summarize) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute,
		HeartbeatTimeout:     2 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{InitialInterval: 2 * time.Second, MaximumInterval: 30 * time.Second, MaximumAttempts: 3},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(skipSummary{}, nil),
	}
}

func (s summarize) Execute(ctx dex.Context, in SummarizeRef) (*dex.StepDecision, error) {
	_, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if in.Through <= meta.SummarizedThrough {
		return dex.GoTo(awaitMessage{d: s.d}, nil), nil
	}
	msgs, err := s.d.readRange(ctx, ctx.FlowID(), meta.SummarizedThrough+1, in.Through)
	if err != nil {
		return nil, err
	}
	var sb strings.Builder
	if meta.Summary != "" {
		sb.WriteString("Earlier summary: " + meta.Summary + "\n")
	}
	for _, m := range msgs {
		if m.Role == roleNotice {
			continue
		}
		c := m.Content
		if len(c) > 600 {
			c = c[:600]
		}
		for _, tc := range m.ToolCalls {
			c += " [tool call " + tc.Name + " " + tc.Arguments + "]"
		}
		sb.WriteString(m.Role + ": " + c + "\n")
	}
	model, err := ModelChoiceAttr.Get(ctx)
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	if model != ModelCareful {
		model = ModelFast
	}
	text, _, err := s.d.svc.Chat(ctx, model, []llmMessage{
		textMsg("system", "You write short summaries of travel conversations."),
		textMsg("user", sb.String()),
		textMsg("user", "Please summarize the conversation above."),
	}, false, nil)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(text) == "" {
		return nil, errors.New("empty summary")
	}
	return dex.GoTo(commitSummary{d: s.d}, SummaryResult{Through: in.Through, Summary: text}), nil
}

type commitSummary struct {
	dex.StepDefaultsNoWaitFor[SummaryResult]
	d *deps
}

func (commitSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: lockTurn}
}

func (s commitSummary) Execute(ctx dex.Context, in SummaryResult) (*dex.StepDecision, error) {
	_, meta, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if in.Through > meta.SummarizedThrough {
		meta.Summary, meta.SummarizedThrough = in.Summary, in.Through
		if err := MetaAttr.Set(ctx, meta); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(awaitMessage{d: s.d}, nil), nil
}

type skipSummary struct {
	dex.StepDefaultsNoWaitFor[SummarizeRef]
	d *deps
}

// A failed summary is not fatal: the next finished answer tries again.
func (s skipSummary) Execute(_ dex.Context, _ SummarizeRef) (*dex.StepDecision, error) {
	return dex.GoTo(awaitMessage{d: s.d}, nil), nil
}
