// Package travel implements the travel assistant as one durable Dex Flow per employee.
//
// Design in short
//   - One Flow per employee ("travel-<employeeId>") that never closes. Each answer is a short
//     chain of Steps that returns to awaitUserMessage.
//   - Messages wait in the UserMessages Channel (FIFO) and are taken one at a time, so they are
//     answered in order after the current answer.
//   - History is a sequentially chunked AttributeMap (100 messages per chunk). A Step loads only
//     the chunks it needs; the preceding Step chooses them per movement. The model gets the
//     ContextSummary plus the most recent messages.
//   - Every Step that changes Conversation or Approval, and the Stop and approval RPCs, take the
//     same two locks, so a Stop can never interleave with a recorded result.
//   - Charging tools (book, cancel) run only in applyApprovalDecision, after an approval bound to
//     the exact request, with a caller-chosen booking reference derived from the approval id.
package travel

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	ConversationAttr  = dex.DefineAttribute[Conversation]("conversation")
	ApprovalAttr      = dex.DefineAttribute[Approval]("approval")
	SummaryAttr       = dex.DefineAttribute[ContextSummary]("context-summary")
	ModelChoiceAttr   = dex.DefineAttribute[string]("model-choice")
	History           = dex.DefineAttributeMap[Chunk]("history")
	UserMessages      = dex.DefineChannel[UserMessage]("user-messages")
	ApprovalDecisions = dex.DefineChannel[ApprovalDecision]("approval-decisions")
	AnswerStream      = dex.DefineStream[StreamEvent]("answer-stream", 4<<20)
)

// TravelConversationFlow is one employee's lifelong conversation.
type TravelConversationFlow struct {
	dex.FlowDefaults
	services Services
}

func NewTravelConversationFlow(services Services) *TravelConversationFlow {
	return &TravelConversationFlow{services: services}
}

func (flow *TravelConversationFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(awaitUserMessage{}),
		dex.DefineStep(generateAnswer{services: flow.services}),
		dex.DefineStep(recordToolExchange{}),
		dex.DefineStep(requestApproval{}),
		dex.DefineStep(awaitApproval{}),
		dex.DefineStep(applyApprovalDecision{services: flow.services}),
		dex.DefineStep(recordAnswer{}),
		dex.DefineStep(closeStoppedTurn{}),
		dex.DefineStep(compactHistory{services: flow.services}),
	}
}

func (*TravelConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{ConversationAttr, ApprovalAttr, SummaryAttr, ModelChoiceAttr, History},
		Channels:   []dex.ChannelDef{UserMessages, ApprovalDecisions},
		Streams:    []dex.StreamDef{AnswerStream},
	}
}

func (flow *TravelConversationFlow) GetRPCs() []dex.RPCDef {
	locks := turnLocks()
	return []dex.RPCDef{
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
		dex.DefineRPC(flow.SendUserMessage, nil),
		dex.DefineRPC(flow.SwitchModel, nil),
		dex.DefineRPC(flow.GetQueuedMessages, &dex.RPCOptions{LoadChannels: []dex.ChannelDef{UserMessages}}),
		dex.DefineRPC(flow.StopAnswer, &dex.RPCOptions{LockAttributes: locks}),
		dex.DefineRPC(flow.RespondToApproval, &dex.RPCOptions{LockAttributes: locks}),
	}
}

// ---- helpers ----

func turnLocks() []dex.AttributeLock {
	return []dex.AttributeLock{dex.LockAttribute(ConversationAttr), dex.LockAttribute(ApprovalAttr)}
}

func orZero[T any](value T, err error) (T, error) {
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		var zero T
		return zero, nil
	}
	return value, err
}

func historyLoads(from, to int) []dex.AttributeMapLoad {
	var loads []dex.AttributeMapLoad
	for _, key := range chunkKeysCovering(from, to) {
		loads = append(loads, History.Load(key))
	}
	return loads
}

// writerOptions: a quick Step that holds the turn locks and appends at nextSeq.
func writerOptions(nextSeq int) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             30 * time.Second,
		ExecuteLockAttributes:            turnLocks(),
		ExecuteLoadAttributeMapInstances: historyLoads(nextSeq, nextSeq+maxAppend),
		ExecuteRetry:                     &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: 5, TotalDuration: 2 * time.Minute},
	}
}

// generateOptions: the model call holds no lock, so Stop is never blocked by it.
func generateOptions(nextSeq int) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             5 * time.Minute,
		HeartbeatTimeout:                 2 * time.Minute,
		ExecuteLoadAttributeMapInstances: historyLoads(nextSeq-RecentWindow, nextSeq),
		ExecuteRetry: &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: MaxStepAttempts,
			TotalDuration: MaxStepAttempts*5*time.Minute + time.Minute},
	}
}

// actionOptions: the charging effect. The locks are held across the booking call and its retries,
// which is what makes a started booking finish before a Stop is processed.
func actionOptions(nextSeq int) *dex.StepOptions {
	options := writerOptions(nextSeq)
	options.ExecuteMethodTimeout = 40 * time.Second
	options.HeartbeatTimeout = 40 * time.Second
	options.ExecuteDurability = dex.StepDurabilitySync
	options.ExecuteRetry = &dex.RetryPolicy{InitialInterval: time.Second, BackoffCoefficient: 2, MaximumAttempts: MaxStepAttempts,
		TotalDuration: MaxStepAttempts*40*time.Second + time.Minute}
	return options
}

func compactOptions(upTo int) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             2 * time.Minute,
		ExecuteLoadAttributeMapInstances: historyLoads(upTo, upTo+compactMaxRange),
		ExecuteRetry:                     &dex.RetryPolicy{MaximumAttempts: 2, TotalDuration: 5 * time.Minute},
	}
}

// appendMessages appends in order and assigns sequence numbers. Each touched chunk is read and
// written once, so a handler never depends on reading its own staged write.
func appendMessages(ctx dex.Context, conv *Conversation, messages ...Message) error {
	var order []string
	staged := map[string]Chunk{}
	for _, message := range messages {
		message.Seq = conv.NextSeq
		key := ChunkKey(message.Seq)
		chunk, ok := staged[key]
		if !ok {
			loaded, err := orZero(History.Get(ctx, key))
			if err != nil {
				return err
			}
			chunk = loaded
			order = append(order, key)
		}
		chunk.Messages = append(chunk.Messages, message)
		staged[key] = chunk
		conv.NextSeq++
	}
	for _, key := range order {
		if err := History.Set(ctx, key, staged[key]); err != nil {
			return err
		}
	}
	return nil
}

// readRange returns the loaded messages with from <= Seq < to.
func readRange(ctx dex.Context, from, to int) ([]Message, error) {
	if from < 0 {
		from = 0
	}
	var out []Message
	for _, key := range chunkKeysCovering(from, to-1) {
		chunk, err := orZero(History.Get(ctx, key))
		if err != nil {
			return nil, err
		}
		for _, message := range chunk.Messages {
			if message.Seq >= from && message.Seq < to {
				out = append(out, message)
			}
		}
	}
	return out, nil
}

// turnIsLive is the guard of every Step that continues an answer: the turn must still be active
// and not stopped. A stale Step of a finished or stopped turn ends its branch silently.
func turnIsLive(conv Conversation, turnID int) bool {
	return conv.Active && !conv.Stopped && conv.TurnID == turnID
}

// compactionDue reports whether enough history is unsummarized to compact, and where the
// unsummarized part starts. Callers return the movement themselves so the graph shows it.
func compactionDue(ctx dex.Context, conv Conversation) (bool, int, error) {
	summary, err := orZero(SummaryAttr.Get(ctx))
	if err != nil {
		return false, 0, err
	}
	return conv.NextSeq-summary.UpToSeq > compactThreshold, summary.UpToSeq, nil
}

func lastAttempt(ctx dex.Context) bool { return ctx.Attempt() >= MaxStepAttempts }

// ---- Steps ----

// awaitUserMessage takes the oldest queued employee message and starts its answer.
//
// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Waits for the next employee message in send order and starts a new answer turn for it."
type awaitUserMessage struct {
	dex.StepDefaults
}

func (awaitUserMessage) GetStepOptions() *dex.StepOptions { return writerOptions(0) }

func (awaitUserMessage) WaitFor(_ dex.Context, _ Cursor) (*dex.Wait, error) {
	return dex.Until(UserMessages.ForOne()), nil
}

func (awaitUserMessage) Execute(ctx dex.Context, _ Cursor) (*dex.StepDecision, error) {
	messages, err := UserMessages.GetConditionResults(ctx)
	if err != nil || len(messages) == 0 {
		return nil, errors.Join(err, errors.New("no user message consumed"))
	}
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	model, err := orZero(ModelChoiceAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if model != ModelCareful {
		model = ModelFast
	}
	// The model is copied here, so a later switch applies from the next answer.
	conv.TurnID++
	conv.Active, conv.Stopped, conv.Model = true, false, model
	if err := appendMessages(ctx, &conv, Message{TurnID: conv.TurnID, Role: RoleUser, Kind: KindText,
		Text: messages[0].Text, ClientMessageID: messages[0].ID}); err != nil {
		return nil, err
	}
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	if err := AnswerStream.Write(ctx, StreamEvent{TurnID: conv.TurnID, Kind: "start"}); err != nil {
		return nil, err
	}
	return dex.GoTo(generateAnswer{}, TurnRef{TurnID: conv.TurnID, Model: model, Round: 1},
		dex.WithStepOptions(generateOptions(conv.NextSeq))), nil
}

// generateAnswer calls the model and runs read-only tools. It holds no lock, so Stop cancels it
// at once; its late writes are discarded.
//
// dex:group group-id:answering group-label:"Answering"
// dex:explanation text:"Calls the selected model with the summary and recent messages, streams the text, and runs read-only tools."
type generateAnswer struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	services Services
}

func (generateAnswer) GetStepOptions() *dex.StepOptions { return generateOptions(0) }

func (step generateAnswer) Execute(ctx dex.Context, turn TurnRef) (*dex.StepDecision, error) {
	if ctx.Attempt() > 1 {
		if err := AnswerStream.Write(ctx, StreamEvent{TurnID: turn.TurnID, Kind: "start"}); err != nil {
			return nil, err
		}
	}
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	summary, err := orZero(SummaryAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	from := conv.NextSeq - RecentWindow
	if summary.UpToSeq > from {
		from = summary.UpToSeq
	}
	recent, err := readRange(ctx, from, conv.NextSeq)
	if err != nil {
		return nil, err
	}
	emit := func(delta string) {
		_ = AnswerStream.Write(ctx, StreamEvent{TurnID: turn.TurnID, Kind: "delta", Text: delta})
	}
	response, err := step.services.Generate(ctx, ModelRequest{Model: turn.Model, Summary: summary.Text, Messages: recent}, emit)
	if err != nil {
		if ctx.Err() != nil || !lastAttempt(ctx) {
			return nil, err
		}
		response = ModelResponse{Text: "Sorry, I could not produce an answer. Please try again."}
	}
	if response.Call == nil {
		return dex.GoTo(recordAnswer{}, AnswerDraft{Turn: turn, Text: response.Text},
			dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
	}
	call := *response.Call
	call.ID = fmt.Sprintf("call-%d-%d", turn.TurnID, turn.Round)
	next := turn
	next.Round++
	if next.Round > maxToolRounds {
		return dex.GoTo(recordAnswer{}, AnswerDraft{Turn: turn, Text: "I could not finish this request within the allowed number of steps."},
			dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
	}
	if IsChargingTool(call.Name) {
		return dex.GoTo(requestApproval{}, ToolRequest{Turn: next, Call: call}, dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	var result string
	switch call.Name {
	case ToolSearchFlights:
		result, err = step.services.SearchFlights(callCtx, call.Args)
	case ToolReadPolicy:
		result, err = step.services.ReadPolicy(callCtx, call.Args["topic"])
	default:
		err = fmt.Errorf("unknown tool %q", call.Name)
	}
	if err != nil {
		if ctx.Err() != nil || (!lastAttempt(ctx) && !errors.Is(err, ErrDefinite)) {
			return nil, err
		}
		result = "Tool failed: " + err.Error()
	}
	return dex.GoTo(recordToolExchange{}, ToolExchange{Request: ToolRequest{Turn: next, Call: call}, Result: result},
		dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
}

// ToolExchange is a finished read-only tool call.
type ToolExchange struct {
	Request ToolRequest `json:"request"`
	Result  string      `json:"result"`
}

// recordToolExchange saves a read-only tool call and its result, then asks the model again.
//
// dex:group group-id:answering group-label:"Answering"
// dex:explanation text:"Saves a read-only tool call and its result in the history, then returns to the model."
type recordToolExchange struct {
	dex.StepDefaultsNoWaitFor[ToolExchange]
}

func (recordToolExchange) GetStepOptions() *dex.StepOptions { return writerOptions(0) }

func (recordToolExchange) Execute(ctx dex.Context, exchange ToolExchange) (*dex.StepDecision, error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	turn := exchange.Request.Turn
	if !turnIsLive(conv, turn.TurnID) {
		return dex.DeadEnd(), nil
	}
	call := exchange.Request.Call
	if err := appendMessages(ctx, &conv,
		Message{TurnID: turn.TurnID, Role: RoleAssistant, Kind: KindToolCall, Text: call.Name, ToolCall: &call},
		Message{TurnID: turn.TurnID, Role: RoleTool, Kind: KindToolResult, Text: exchange.Result, ToolCall: &call},
	); err != nil {
		return nil, err
	}
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	return dex.GoTo(generateAnswer{}, turn, dex.WithStepOptions(generateOptions(conv.NextSeq))), nil
}

// requestApproval records the exact request that needs the employee's approval.
//
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Saves the booking or cancellation request as a pending approval and shows it to the employee."
type requestApproval struct {
	dex.StepDefaultsNoWaitFor[ToolRequest]
}

func (requestApproval) GetStepOptions() *dex.StepOptions { return writerOptions(0) }

func (requestApproval) Execute(ctx dex.Context, request ToolRequest) (*dex.StepDecision, error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if !turnIsLive(conv, request.Turn.TurnID) {
		return dex.DeadEnd(), nil
	}
	call := request.Call
	approval := Approval{
		ID: "appr-" + call.ID, TurnID: request.Turn.TurnID, Call: call,
		Description: DescribeCall(call), Status: ApprovalPending,
	}
	approval.Digest = ApprovalDigest(approval.ID, call)
	if err := ApprovalAttr.Set(ctx, approval); err != nil {
		return nil, err
	}
	if err := appendMessages(ctx, &conv, Message{TurnID: request.Turn.TurnID, Role: RoleAssistant, Kind: KindToolCall,
		Text: approval.Description + " (waiting for approval)", ToolCall: &call}); err != nil {
		return nil, err
	}
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	if err := AnswerStream.Write(ctx, StreamEvent{TurnID: request.Turn.TurnID, Kind: "approval", Text: approval.ID}); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitApproval{}, WaitingApproval{Turn: request.Turn, ApprovalID: approval.ID}), nil
}

// awaitApproval waits, without a deadline, for the employee's decision.
//
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits for the employee to approve or reject the pending request, for as long as it takes."
type awaitApproval struct {
	dex.StepDefaults
}

func (awaitApproval) WaitFor(_ dex.Context, _ WaitingApproval) (*dex.Wait, error) {
	return dex.Until(ApprovalDecisions.ForOne()), nil
}

func (awaitApproval) Execute(ctx dex.Context, waiting WaitingApproval) (*dex.StepDecision, error) {
	decisions, err := ApprovalDecisions.GetConditionResults(ctx)
	if err != nil || len(decisions) == 0 {
		return nil, errors.Join(err, errors.New("no approval decision consumed"))
	}
	if decisions[0].ApprovalID != waiting.ApprovalID {
		return dex.GoTo(awaitApproval{}, waiting), nil // a stale decision from a stopped turn
	}
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	return dex.GoTo(applyApprovalDecision{}, ApprovalOutcome{Turn: waiting.Turn, ApprovalID: waiting.ApprovalID, Approve: decisions[0].Approve},
		dex.WithStepOptions(actionOptions(conv.NextSeq))), nil
}

// applyApprovalDecision is the only place a charge or credit happens.
//
// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Runs the approved booking or cancellation exactly once with a stable reference, or records the rejection."
type applyApprovalDecision struct {
	dex.StepDefaultsNoWaitFor[ApprovalOutcome]
	services Services
}

func (applyApprovalDecision) GetStepOptions() *dex.StepOptions { return actionOptions(0) }

func (step applyApprovalDecision) Execute(ctx dex.Context, outcome ApprovalOutcome) (*dex.StepDecision, error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	approval, err := orZero(ApprovalAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	// A Stop that was processed before this Step started wins: nothing ran, nothing is charged.
	if !turnIsLive(conv, outcome.Turn.TurnID) || approval.ID != outcome.ApprovalID {
		return dex.DeadEnd(), nil
	}
	call := approval.Call
	var text string
	switch {
	case !outcome.Approve:
		if approval.Status != ApprovalRejected {
			return dex.DeadEnd(), nil
		}
		text = "The employee declined. Nothing was booked or cancelled."
	case approval.Status != ApprovalApproved:
		return dex.DeadEnd(), nil
	default:
		// The reference derives from durable identity only, so every attempt of this approved
		// request uses the same one, and the service returns the first result for it.
		approval.Reference = BookingReference(ctx.FlowID(), approval.ID)
		callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		var result string
		if call.Name == ToolBookFlight {
			result, err = step.services.BookFlight(callCtx, approval.Reference, call.Args)
		} else {
			result, err = step.services.CancelBooking(callCtx, approval.Reference, call.Args)
		}
		switch {
		case err == nil:
			approval.Status, text = ApprovalExecuted, result
		case ctx.Err() != nil:
			return nil, err
		case errors.Is(err, ErrDefinite):
			approval.Status, text = ApprovalRejected, "The service refused the request, nothing was charged: "+err.Error()
		case !lastAttempt(ctx):
			return nil, err // outcome unknown: retry with the same reference
		default:
			approval.Status = ApprovalUnknown
			text = "The service did not confirm the result (reference " + approval.Reference + "). Do not repeat the request; ask support to check this reference."
		}
	}
	if err := ApprovalAttr.Set(ctx, approval); err != nil {
		return nil, err
	}
	if err := appendMessages(ctx, &conv, Message{TurnID: outcome.Turn.TurnID, Role: RoleTool, Kind: KindToolResult, Text: text, ToolCall: &call}); err != nil {
		return nil, err
	}
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	return dex.GoTo(generateAnswer{}, outcome.Turn, dex.WithStepOptions(generateOptions(conv.NextSeq))), nil
}

// recordAnswer saves the final answer and ends the turn.
//
// dex:group group-id:answering group-label:"Answering"
// dex:explanation text:"Saves the finished answer in the history, ends the turn, and compacts old history when needed."
type recordAnswer struct {
	dex.StepDefaultsNoWaitFor[AnswerDraft]
}

func (recordAnswer) GetStepOptions() *dex.StepOptions { return writerOptions(0) }

func (recordAnswer) Execute(ctx dex.Context, draft AnswerDraft) (*dex.StepDecision, error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if !turnIsLive(conv, draft.Turn.TurnID) {
		return dex.DeadEnd(), nil
	}
	if err := appendMessages(ctx, &conv, Message{TurnID: draft.Turn.TurnID, Role: RoleAssistant, Kind: KindText, Text: draft.Text}); err != nil {
		return nil, err
	}
	conv.Active = false
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	if err := AnswerStream.Write(ctx, StreamEvent{TurnID: draft.Turn.TurnID, Kind: "end"}); err != nil {
		return nil, err
	}
	due, upTo, err := compactionDue(ctx, conv)
	if err != nil {
		return nil, err
	}
	if due {
		return dex.GoTo(compactHistory{}, CompactionRequest{NextSeq: conv.NextSeq}, dex.WithStepOptions(compactOptions(upTo))), nil
	}
	return dex.GoTo(awaitUserMessage{}, Cursor{NextSeq: conv.NextSeq}, dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
}

// closeStoppedTurn is started by the StopAnswer RPC and is the only Step that ends a stopped turn.
//
// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Ends a turn the employee stopped, keeps any result already recorded, and returns to waiting for messages."
type closeStoppedTurn struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (closeStoppedTurn) GetStepOptions() *dex.StepOptions { return writerOptions(0) }

func (closeStoppedTurn) Execute(ctx dex.Context, turn TurnRef) (*dex.StepDecision, error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if !conv.Active || !conv.Stopped || conv.TurnID != turn.TurnID {
		return dex.DeadEnd(), nil
	}
	approval, err := orZero(ApprovalAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if approval.TurnID == turn.TurnID && (approval.Status == ApprovalPending || approval.Status == ApprovalApproved) {
		approval.Status = ApprovalCancelled
		if err := ApprovalAttr.Set(ctx, approval); err != nil {
			return nil, err
		}
	}
	if err := appendMessages(ctx, &conv, Message{TurnID: turn.TurnID, Role: RoleAssistant, Kind: KindStopped, Text: "(answer stopped by the employee)"}); err != nil {
		return nil, err
	}
	conv.Active, conv.Stopped = false, false
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	if err := AnswerStream.Write(ctx, StreamEvent{TurnID: turn.TurnID, Kind: "stopped"}); err != nil {
		return nil, err
	}
	due, upTo, err := compactionDue(ctx, conv)
	if err != nil {
		return nil, err
	}
	if due {
		return dex.GoTo(compactHistory{}, CompactionRequest{NextSeq: conv.NextSeq}, dex.WithStepOptions(compactOptions(upTo))), nil
	}
	return dex.GoTo(awaitUserMessage{}, Cursor{NextSeq: conv.NextSeq}, dex.WithStepOptions(writerOptions(conv.NextSeq))), nil
}

// compactHistory folds old messages into the summary. The history itself is never deleted.
//
// dex:group group-id:maintenance group-label:"Maintenance"
// dex:explanation text:"Summarizes older messages so the model receives a summary plus recent messages, without deleting any history."
type compactHistory struct {
	dex.StepDefaultsNoWaitFor[CompactionRequest]
	services Services
}

func (compactHistory) GetStepOptions() *dex.StepOptions { return compactOptions(0) }

func (step compactHistory) Execute(ctx dex.Context, request CompactionRequest) (*dex.StepDecision, error) {
	summary, err := orZero(SummaryAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	to := request.NextSeq - compactKeep
	if to > summary.UpToSeq+compactMaxRange {
		to = summary.UpToSeq + compactMaxRange
	}
	if to > summary.UpToSeq {
		messages, err := readRange(ctx, summary.UpToSeq, to)
		if err != nil {
			return nil, err
		}
		text, err := step.services.Summarize(ctx, summary.Text, messages)
		if err != nil {
			if ctx.Err() != nil {
				return nil, err
			}
			// Compaction is an optimization; try again after a later turn.
		} else if err := SummaryAttr.Set(ctx, ContextSummary{Text: text, UpToSeq: to}); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(awaitUserMessage{}, Cursor{NextSeq: request.NextSeq}, dex.WithStepOptions(writerOptions(request.NextSeq))), nil
}

// ---- RPCs ----

// ErrInvalidInput marks an input the Flow rejects.
var ErrInvalidInput = errors.New("invalid input")

// SendResult is the answer to SendUserMessage.
type SendResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// SendUserMessage queues one message. Messages are answered in the order they were accepted.
func (*TravelConversationFlow) SendUserMessage(ctx dex.Context, message UserMessage) (*dex.RPCResult[SendResult], error) {
	text := strings.TrimSpace(message.Text)
	switch {
	case message.ID == "":
		return &dex.RPCResult[SendResult]{Output: SendResult{Reason: "message id is required"}}, nil
	case text == "" || !utf8.ValidString(text):
		return &dex.RPCResult[SendResult]{Output: SendResult{Reason: "message text is empty or invalid"}}, nil
	case len(text) > maxMessageBytes:
		return &dex.RPCResult[SendResult]{Output: SendResult{Reason: "message is too long"}}, nil
	}
	message.Text = text
	if err := UserMessages.Publish(ctx, message); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SendResult]{Output: SendResult{Accepted: true}}, nil
}

// SwitchModel stores the employee's choice. A turn copies it when it starts.
func (*TravelConversationFlow) SwitchModel(ctx dex.Context, model string) (*dex.RPCResult[string], error) {
	if model != ModelFast && model != ModelCareful {
		return nil, errors.Join(ErrInvalidInput, errors.New("model must be fast or careful"))
	}
	if err := ModelChoiceAttr.Set(ctx, model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[string]{Output: model}, nil
}

// GetQueuedMessages lists messages that wait for their turn, oldest first.
func (*TravelConversationFlow) GetQueuedMessages(ctx dex.Context, _ dex.None) (*dex.RPCResult[[]UserMessage], error) {
	pending, err := UserMessages.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]UserMessage, 0, len(pending))
	for _, message := range pending {
		out = append(out, message.Value)
	}
	return &dex.RPCResult[[]UserMessage]{Output: out}, nil
}

// StopResult is the answer to StopAnswer.
type StopResult struct {
	Stopped bool `json:"stopped"`
	TurnID  int  `json:"turnId"`
}

// StopAnswer ends the active answer. It cancels the model call and the approval wait, and starts
// closeStoppedTurn. It takes the turn locks, so while a booking or cancellation is running it
// fails with a lock conflict (callers retry); that is how a started charge finishes first.
func (*TravelConversationFlow) StopAnswer(ctx dex.Context, _ dex.None) (*dex.RPCResult[StopResult], error) {
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	if !conv.Active || conv.Stopped {
		return &dex.RPCResult[StopResult]{Output: StopResult{TurnID: conv.TurnID}}, nil
	}
	conv.Stopped = true
	if err := ConversationAttr.Set(ctx, conv); err != nil {
		return nil, err
	}
	closeOptions := dex.WithStepOptions(writerOptions(conv.NextSeq))
	closing := dex.MovementOf(closeStoppedTurn{}, TurnRef{TurnID: conv.TurnID, Model: conv.Model}, closeOptions)
	result := &dex.RPCResult[StopResult]{
		Output:    StopResult{Stopped: true, TurnID: conv.TurnID},
		NextSteps: []dex.StepMovement{closing},
	}
	return result.CancelSteps(generateAnswer{}, awaitApproval{}), nil
}

// ApprovalResponse is the employee's decision on one exact request.
type ApprovalResponse struct {
	ApprovalID string `json:"approvalId"`
	// Digest must equal the pending approval's digest: the decision applies to that exact request.
	Digest  string `json:"digest"`
	Approve bool   `json:"approve"`
}

// ApprovalResult says whether the decision was accepted.
type ApprovalResult struct {
	Accepted bool   `json:"accepted"`
	Reason   string `json:"reason,omitempty"`
}

// RespondToApproval accepts one decision for the pending request. A second decision, a decision
// for another request, or a decision after Stop is rejected, so a request runs at most once.
func (*TravelConversationFlow) RespondToApproval(ctx dex.Context, response ApprovalResponse) (*dex.RPCResult[ApprovalResult], error) {
	reject := func(reason string) (*dex.RPCResult[ApprovalResult], error) {
		return &dex.RPCResult[ApprovalResult]{Output: ApprovalResult{Reason: reason}}, nil
	}
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	approval, err := orZero(ApprovalAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	switch {
	case approval.ID == "" || approval.ID != response.ApprovalID:
		return reject("no such approval")
	case approval.Digest != response.Digest:
		return reject("the decision does not match the pending request")
	case approval.Status != ApprovalPending:
		return reject("the approval is already " + approval.Status)
	case !turnIsLive(conv, approval.TurnID):
		return reject("the answer was stopped")
	}
	approval.Status = ApprovalRejected
	if response.Approve {
		approval.Status = ApprovalApproved
	}
	if err := ApprovalAttr.Set(ctx, approval); err != nil {
		return nil, err
	}
	if err := ApprovalDecisions.Publish(ctx, ApprovalDecision{ApprovalID: approval.ID, Approve: response.Approve}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[ApprovalResult]{Output: ApprovalResult{Accepted: true}}, nil
}

// GetDexSummary feeds the Dex Web run list.
//
// dex:field attribute-key:model-choice value-type:string editable:false description:"Model for the next answer"
func (*TravelConversationFlow) GetDexSummary(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	model, err := orZero(ModelChoiceAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{"model-choice": model}}, nil
}

// GetDexDisplay feeds the Dex Web run detail.
//
// dex:field attribute-key:model-choice value-type:string editable:false description:"Model for the next answer"
// dex:field attribute-key:conversation value-type:json editable:false description:"Turn and history position"
// dex:field attribute-key:approval value-type:json editable:false description:"Latest approval request"
// dex:field attribute-key:context-summary value-type:json editable:false description:"Summary given to the model"
func (*TravelConversationFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	model, err := orZero(ModelChoiceAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	conv, err := orZero(ConversationAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	approval, err := orZero(ApprovalAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	summary, err := orZero(SummaryAttr.Get(ctx))
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"model-choice": model, "conversation": conv, "approval": approval, "context-summary": summary,
	}}, nil
}
