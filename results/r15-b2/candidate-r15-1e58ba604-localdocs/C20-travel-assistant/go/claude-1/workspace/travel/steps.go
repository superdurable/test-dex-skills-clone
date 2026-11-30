package travel

import (
	"encoding/json"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

type StartInput struct {
	Employee string `json:"employee"`
}
type Idle struct{}
type TurnInput struct {
	TurnID string `json:"turnId"`
}
type CommitModelInput struct {
	TurnID string      `json:"turnId"`
	Result ModelResult `json:"result"`
}
type ToolRun struct {
	TurnID string   `json:"turnId"`
	Call   ToolCall `json:"call"`
}
type CommitToolInput struct {
	TurnID  string `json:"turnId"`
	CallID  string `json:"callId"`
	Output  string `json:"output"`
	IsError bool   `json:"isError"`
}
type SummaryInput struct {
	Through int64  `json:"through"`
	Summary string `json:"summary"`
}

func sameJSON(a, b string) bool {
	var x, y any
	if json.Unmarshal([]byte(a), &x) != nil || json.Unmarshal([]byte(b), &y) != nil {
		return a == b
	}
	return reflect.DeepEqual(x, y)
}

var convLock = []dex.AttributeLock{dex.LockAttribute(ConversationAttr)}

// ---------------------------------------------------------------- start

// dex:group Conversation
// dex:explanation text:"Records the employee that owns this long-lived conversation and starts waiting for messages."
type StartConversation struct{ dex.StepDefaultsNoWaitFor[StartInput] }

func (StartConversation) Execute(ctx dex.Context, in StartInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	s.conv.Employee = in.Employee
	if err := s.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitUserMessage{}, Idle{}), nil
}

// finish ends the active turn and picks the next Step. Callers hold the lock.
func (s *state) finish(ctx dex.Context) (*dex.StepDecision, error) {
	s.conv.Turn = TurnState{ID: s.conv.Turn.ID}
	if err := s.save(ctx); err != nil {
		return nil, err
	}
	if s.conv.NextSeq-s.conv.SummarizedThrough >= SummarizeAfter {
		return dex.GoTo(Summarize{}, Idle{}), nil
	}
	return dex.GoTo(AwaitUserMessage{}, Idle{}), nil
}

// ---------------------------------------------------------------- next message

// dex:group Conversation
// dex:explanation text:"Waits for the next queued employee message in sending order and opens an answer for it with the model chosen now."
type AwaitUserMessage struct{ dex.StepDefaults }

func (AwaitUserMessage) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: convLock}
}

func (AwaitUserMessage) WaitFor(dex.Context, Idle) (*dex.Wait, error) {
	return dex.Until(UserMessages.ForOne()), nil
}

func (AwaitUserMessage) Execute(ctx dex.Context, _ Idle) (*dex.StepDecision, error) {
	msgs, err := UserMessages.GetConditionResults(ctx)
	if err != nil || len(msgs) == 0 {
		return nil, fmt.Errorf("no message consumed: %v", err)
	}
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	model, err := ModelChoiceAttr.Get(ctx)
	if err != nil {
		if !notFound(err) {
			return nil, err
		}
		model = ModelFast
	}
	m := msgs[0]
	seq := s.conv.NextSeq
	turnID := fmt.Sprintf("t%d", seq)
	if _, err := s.append(ctx, Message{Role: RoleUser, Text: m.Text, MessageID: m.MessageID, TurnID: turnID, SentAt: m.SentAt}); err != nil {
		return nil, err
	}
	s.conv.Turn = TurnState{ID: turnID, Active: true, Model: model}
	if err := s.save(ctx); err != nil {
		return nil, err
	}
	return dex.GoTo(CallModel{}, TurnInput{TurnID: turnID}), nil
}

// ---------------------------------------------------------------- model call

const systemPrompt = "You are a corporate travel assistant. Search flights and read the travel policy with tools. " +
	"Booking and cancelling charge or credit the company card; the system asks the employee to approve each one."

// dex:group Answer
// dex:explanation text:"Calls the chosen language model with the summary and recent messages and streams the answer text as it is written."
type CallModel struct {
	dex.StepDefaultsNoWaitFor[TurnInput]
	svc *Services
}

func (CallModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 10 * time.Minute,
		HeartbeatTimeout:     5 * time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 4, TotalDuration: 10 * time.Minute},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(ModelFailed{}, nil),
	}
}

func (st CallModel) Execute(ctx dex.Context, in TurnInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !s.activeTurn(in.TurnID) || s.conv.Turn.StopRequested {
		return dex.DeadEnd(), nil // stopped: the Stop RPC resolves the turn
	}
	model := s.conv.Turn.Model
	attempt := ctx.Attempt()
	res, err := st.svc.Chat(ctx, model, s.modelContext(), true, func(d string) error {
		return AnswerStream.Write(ctx, AnswerDelta{TurnID: in.TurnID, Attempt: attempt, Model: model, Delta: d})
	})
	if err != nil {
		return nil, err
	}
	return dex.GoTo(CommitModelResult{}, CommitModelInput{TurnID: in.TurnID, Result: *res}), nil
}

// modelContext is the summary plus the recent, not yet summarized messages.
func (s *state) modelContext() []llmMessage {
	out := []llmMessage{{Role: "system", Content: strp(systemPrompt)}}
	if s.conv.Summary != "" {
		out = append(out, llmMessage{Role: "system", Content: strp("Summary of the earlier conversation: " + s.conv.Summary)})
	}
	var win []Message
	for _, m := range s.recent {
		if m.Seq >= s.conv.SummarizedThrough && m.Role != RoleNotice {
			win = append(win, m)
		}
	}
	if len(win) > ContextCap {
		win = win[len(win)-ContextCap:]
	}
	for len(win) > 0 && win[0].Role == RoleTool {
		win = win[1:]
	}
	for _, m := range win {
		switch m.Role {
		case RoleUser:
			out = append(out, llmMessage{Role: "user", Content: strp(m.Text)})
		case RoleTool:
			out = append(out, llmMessage{Role: "tool", Content: strp(m.Text), ToolCallID: m.CallID})
		case RoleAssistant:
			lm := llmMessage{Role: "assistant"}
			if m.Text != "" {
				lm.Content = strp(m.Text)
			}
			for _, c := range m.ToolCalls {
				tc := llmToolCall{ID: c.CallID, Type: "function"}
				tc.Function.Name, tc.Function.Arguments = c.Name, c.Arguments
				lm.ToolCalls = append(lm.ToolCalls, tc)
			}
			out = append(out, lm)
		}
	}
	return out
}

// dex:group Answer
// dex:explanation text:"Turns an exhausted model call into a visible failure result so the conversation keeps going."
type ModelFailed struct{ dex.StepDefaultsNoWaitFor[TurnInput] }

func (ModelFailed) Execute(_ dex.Context, in TurnInput) (*dex.StepDecision, error) {
	return dex.GoTo(CommitModelResult{}, CommitModelInput{TurnID: in.TurnID,
		Result: ModelResult{Error: "the language model did not answer"}}), nil
}

func needsApproval(name string) bool { return name == "book_flight" || name == "cancel_booking" }

// dex:group Answer
// dex:explanation text:"Under the conversation lock saves the model answer, then finishes the turn, runs a read-only tool, or asks the employee for approval."
type CommitModelResult struct{ dex.StepDefaultsNoWaitFor[CommitModelInput] }

func (CommitModelResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: convLock}
}

func (CommitModelResult) Execute(ctx dex.Context, in CommitModelInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if !s.activeTurn(in.TurnID) {
		return dex.DeadEnd(), nil
	}
	t := &s.conv.Turn
	if t.StopRequested {
		return dex.GoTo(ResolveStoppedTurn{}, TurnInput{TurnID: in.TurnID}), nil
	}
	r := in.Result
	if r.Error != "" {
		if err := s.notice(ctx, t.ID, "The assistant could not answer: "+r.Error); err != nil {
			return nil, err
		}
		return s.finish(ctx)
	}
	if r.Tool == nil {
		if _, err := s.append(ctx, Message{Role: RoleAssistant, Text: r.Text, TurnID: t.ID, Model: t.Model}); err != nil {
			return nil, err
		}
		return s.finish(ctx)
	}
	t.Rounds++
	if t.Rounds > MaxToolRounds {
		if err := s.notice(ctx, t.ID, "Stopped: too many tool calls in one answer."); err != nil {
			return nil, err
		}
		return s.finish(ctx)
	}
	call := *r.Tool
	call.CallID = fmt.Sprintf("call-%d", s.conv.NextSeq) // the assistant message's own sequence number
	if _, err := s.append(ctx, Message{Role: RoleAssistant, Text: r.Text, TurnID: t.ID, Model: t.Model, ToolCalls: []ToolCall{call}}); err != nil {
		return nil, err
	}
	t.Open = &OpenCall{ToolCall: call, NeedsApproval: needsApproval(call.Name)}
	if bad := validateTool(call); bad != "" {
		if err := s.save(ctx); err != nil {
			return nil, err
		}
		return dex.GoTo(CommitToolResult{}, CommitToolInput{TurnID: t.ID, CallID: call.CallID, Output: bad, IsError: true}), nil
	}
	if err := s.save(ctx); err != nil {
		return nil, err
	}
	if t.Open.NeedsApproval {
		// The request now waits, visible in the snapshot, for DecideApproval.
		return dex.DeadEnd(), nil
	}
	return dex.GoTo(RunReadTool{}, ToolRun{TurnID: t.ID, Call: call}), nil
}

func validateTool(c ToolCall) string {
	var a map[string]any
	if json.Unmarshal([]byte(c.Arguments), &a) != nil {
		return "invalid tool arguments"
	}
	get := func(k string) string { v, _ := a[k].(string); return strings.TrimSpace(v) }
	switch c.Name {
	case "search_flights":
		if get("origin") == "" || get("destination") == "" {
			return "origin and destination are required"
		}
	case "read_travel_policy":
	case "book_flight":
		if get("flight_number") == "" {
			return "flight_number is required"
		}
	case "cancel_booking":
		if get("booking_number") == "" {
			return "booking_number is required"
		}
	default:
		return "unknown tool " + c.Name
	}
	return ""
}

func argOf(c ToolCall, k string) string {
	var a map[string]any
	_ = json.Unmarshal([]byte(c.Arguments), &a)
	v, _ := a[k].(string)
	return strings.TrimSpace(v)
}

// ---------------------------------------------------------------- tools

var toolRetry = &dex.RetryPolicy{InitialInterval: time.Second, MaximumInterval: 20 * time.Second, MaximumAttempts: 8, TotalDuration: 10 * time.Minute}

// dex:group Tools
// dex:explanation text:"Runs a read-only tool, flight search or travel policy lookup; Stop may cancel it."
type RunReadTool struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	svc *Services
}

func (RunReadTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute, HeartbeatTimeout: 2 * time.Minute,
		ExecuteRetry:   toolRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ToolFailed{}, nil),
	}
}

func toolResult(in ToolRun, out string, err error) (*dex.StepDecision, error) {
	if err != nil {
		if pe, ok := err.(*PermanentError); ok {
			return dex.GoTo(CommitToolResult{}, CommitToolInput{TurnID: in.TurnID, CallID: in.Call.CallID, Output: pe.Msg, IsError: true}), nil
		}
		return nil, err // repeated by Dex's retry with the same references
	}
	return dex.GoTo(CommitToolResult{}, CommitToolInput{TurnID: in.TurnID, CallID: in.Call.CallID, Output: out}), nil
}

func (st RunReadTool) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	var out string
	var err error
	switch in.Call.Name {
	case "search_flights":
		out, err = st.svc.SearchFlights(ctx, argOf(in.Call, "origin"), argOf(in.Call, "destination"), argOf(in.Call, "date"))
	case "read_travel_policy":
		out, err = st.svc.ReadPolicy(ctx, argOf(in.Call, "topic"))
	default:
		err = &PermanentError{Msg: "unknown tool " + in.Call.Name}
	}
	return toolResult(in, out, err)
}

// effectReference is the same for every attempt, retry and re-run of one approved request.
func effectReference(ctx dex.Context, kind string, c ToolCall) string {
	return kind + "-" + ctx.FlowID() + "-" + c.CallID
}

func employeeOf(ctx dex.Context) string {
	conv, _ := ConversationAttr.Get(ctx)
	return conv.Employee
}

// dex:group Tools
// dex:explanation text:"Books the approved flight once, charging the company card, using a reference derived from the approved request so repeats are one booking."
type BookFlight struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	svc *Services
}

func (BookFlight) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute, HeartbeatTimeout: 2 * time.Minute,
		ExecuteRetry:   toolRetry,
		ExecuteFailure: dex.ProceedToOnExecuteFailure(ToolFailed{}, nil),
	}
}

func (st BookFlight) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	// A timeout after the service applied the booking is retried with the same
	// reference; the service returns the original booking instead of a second one.
	out, err := st.svc.BookFlight(ctx, effectReference(ctx, "book", in.Call), in.Call.CallID, employeeOf(ctx),
		argOf(in.Call, "flight_number"), argOf(in.Call, "date"))
	return toolResult(in, out, err)
}

// dex:group Tools
// dex:explanation text:"Cancels the approved booking once, crediting the company card, using a reference derived from the approved request so repeats are one cancellation."
type CancelBooking struct {
	dex.StepDefaultsNoWaitFor[ToolRun]
	svc *Services
}

func (CancelBooking) GetStepOptions() *dex.StepOptions { return BookFlight{}.GetStepOptions() }

func (st CancelBooking) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	out, err := st.svc.CancelBooking(ctx, effectReference(ctx, "cancel", in.Call), in.Call.CallID, employeeOf(ctx),
		argOf(in.Call, "booking_number"))
	return toolResult(in, out, err)
}

// dex:group Tools
// dex:explanation text:"Records an explicit failed or unknown outcome when a tool call ran out of retries, so the answer can continue."
type ToolFailed struct{ dex.StepDefaultsNoWaitFor[ToolRun] }

func (ToolFailed) Execute(ctx dex.Context, in ToolRun) (*dex.StepDecision, error) {
	msg := "The tool failed after repeated attempts."
	if needsApproval(in.Call.Name) {
		msg = "The service did not confirm this request after repeated attempts, so the outcome is unknown. " +
			"Reference " + effectReference(ctx, map[bool]string{true: "book", false: "cancel"}[in.Call.Name == "book_flight"], in.Call) +
			". Do not assume it succeeded or failed."
	}
	return dex.GoTo(CommitToolResult{}, CommitToolInput{TurnID: in.TurnID, CallID: in.Call.CallID, Output: msg, IsError: true}), nil
}

// dex:group Tools
// dex:explanation text:"Under the conversation lock saves a tool result, then continues the answer or resolves a stopped turn."
type CommitToolResult struct{ dex.StepDefaultsNoWaitFor[CommitToolInput] }

func (CommitToolResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: convLock}
}

func (CommitToolResult) Execute(ctx dex.Context, in CommitToolInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	t := &s.conv.Turn
	if !s.activeTurn(in.TurnID) || t.Open == nil || t.Open.CallID != in.CallID {
		return dex.DeadEnd(), nil // already resolved by Stop
	}
	if _, err := s.append(ctx, Message{Role: RoleTool, Text: in.Output, CallID: in.CallID, IsError: in.IsError, TurnID: t.ID}); err != nil {
		return nil, err
	}
	t.Open = nil
	if err := s.save(ctx); err != nil {
		return nil, err
	}
	if t.StopRequested {
		return dex.GoTo(ResolveStoppedTurn{}, TurnInput{TurnID: in.TurnID}), nil
	}
	return dex.GoTo(CallModel{}, TurnInput{TurnID: in.TurnID}), nil
}

// ---------------------------------------------------------------- stop

// dex:group Answer
// dex:explanation text:"Ends a stopped answer: keeps everything already saved, marks an unrun tool call as not executed, and lets the next message start."
type ResolveStoppedTurn struct{ dex.StepDefaultsNoWaitFor[TurnInput] }

func (ResolveStoppedTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: convLock}
}

func (ResolveStoppedTurn) Execute(ctx dex.Context, in TurnInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	t := &s.conv.Turn
	if !s.activeTurn(in.TurnID) || !t.StopRequested {
		return dex.DeadEnd(), nil // another resolver already ended it
	}
	if t.Open != nil && t.Open.Admitted {
		return dex.DeadEnd(), nil // an approved booking or cancellation finishes first; its commit resolves
	}
	if t.Open != nil {
		if _, err := s.append(ctx, Message{Role: RoleTool, CallID: t.Open.CallID, IsError: true, TurnID: t.ID,
			Text: "Not executed: the employee stopped this answer before it ran."}); err != nil {
			return nil, err
		}
	}
	if err := s.notice(ctx, t.ID, "Answer stopped."); err != nil {
		return nil, err
	}
	return s.finish(ctx)
}

// ---------------------------------------------------------------- compaction

// dex:group Conversation
// dex:explanation text:"Asks the model to summarize older messages so later answers need only the summary plus recent messages."
type Summarize struct {
	dex.StepDefaultsNoWaitFor[Idle]
	svc *Services
}

func (Summarize) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 5 * time.Minute, HeartbeatTimeout: 5 * time.Minute,
		ExecuteRetry:   &dex.RetryPolicy{MaximumAttempts: 3, TotalDuration: 5 * time.Minute},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(AwaitUserMessage{}, nil),
	}
}

func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func (st Summarize) Execute(ctx dex.Context, _ Idle) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	through := s.conv.NextSeq - KeepUnsummarized
	if through <= s.conv.SummarizedThrough {
		return dex.GoTo(AwaitUserMessage{}, Idle{}), nil
	}
	var sb strings.Builder
	if s.conv.Summary != "" {
		sb.WriteString("Earlier summary: " + s.conv.Summary + "\n")
	}
	for _, m := range s.recent {
		if m.Seq >= s.conv.SummarizedThrough && m.Seq < through && m.Role != RoleNotice {
			txt := m.Text
			for _, c := range m.ToolCalls {
				txt += " [tool call " + c.Name + " " + c.Arguments + "]"
			}
			sb.WriteString(m.Role + ": " + clip(txt, 600) + "\n")
		}
	}
	msgs := []llmMessage{
		{Role: "system", Content: strp("You compress a travel conversation. Keep bookings, booking numbers, and employee preferences.")},
		{Role: "user", Content: strp(sb.String())},
		{Role: "user", Content: strp("Summarize")},
	}
	res, err := st.svc.Chat(ctx, ModelFast, msgs, false, nil)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(res.Text) == "" {
		return dex.GoTo(AwaitUserMessage{}, Idle{}), nil
	}
	return dex.GoTo(CommitSummary{}, SummaryInput{Through: through, Summary: res.Text}), nil
}

// dex:group Conversation
// dex:explanation text:"Under the conversation lock stores the new summary and the sequence number it covers; full history stays readable."
type CommitSummary struct{ dex.StepDefaultsNoWaitFor[SummaryInput] }

func (CommitSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{ExecuteLockAttributes: convLock}
}

func (CommitSummary) Execute(ctx dex.Context, in SummaryInput) (*dex.StepDecision, error) {
	s, err := loadState(ctx)
	if err != nil {
		return nil, err
	}
	if in.Through > s.conv.SummarizedThrough {
		s.conv.Summary, s.conv.SummarizedThrough = in.Summary, in.Through
		if err := s.save(ctx); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(AwaitUserMessage{}, Idle{}), nil
}
