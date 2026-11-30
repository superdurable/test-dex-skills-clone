package travel

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	conversation = dex.DefineAttribute[state]("conversation")
	AnswerStream = dex.DefineStream[LiveAnswer]("answer", 8<<20)
)

type ConversationFlow struct {
	dex.FlowDefaults
	services *Services
	archive  *Archive
}

func NewConversationFlow(services *Services, archive *Archive) *ConversationFlow {
	return &ConversationFlow{services: services, archive: archive}
}

func (flow *ConversationFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(beginTurn{}),
		dex.DefineStep(generateAnswer{services: flow.services, archive: flow.archive}),
		dex.DefineStep(commitAnswer{}),
		dex.DefineStep(routeTool{}),
		dex.DefineStep(readTool{services: flow.services}),
		dex.DefineStep(admitEffect{}),
		dex.DefineStep(runEffect{services: flow.services}),
		dex.DefineStep(retryEffect{}),
		dex.DefineStep(commitTool{}),
		dex.DefineStep(failTurn{}),
		dex.DefineStep(archiveTurn{archive: flow.archive}),
		dex.DefineStep(retryArchive{}),
		dex.DefineStep(publishArchive{}),
		dex.DefineStep(summarizeHistory{services: flow.services, archive: flow.archive}),
		dex.DefineStep(commitSummary{}),
	}
}

func (*ConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{conversation},
		Streams:    []dex.StreamDef{AnswerStream},
	}
}

func (flow *ConversationFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SendMessage, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(conversation)}}),
		dex.DefineRPC(flow.ChooseModel, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(conversation)}}),
		dex.DefineRPC(flow.DecideApproval, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(conversation)}}),
		dex.DefineRPC(flow.StopAnswer, &dex.RPCOptions{LockAttributes: []dex.AttributeLock{dex.LockAttribute(conversation)}}),
		dex.DefineRPC(flow.ReadState, nil),
		dex.DefineRPC(flow.ReadHistory, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func InitialState(employee string) (dex.InitialAttributeDef, error) {
	return dex.InitialAttribute(conversation, state{Employee: employee, Model: "fast", Phase: ready})
}

func (*ConversationFlow) SendMessage(ctx dex.Context, input string) (*dex.RPCResult[ActionReply], error) {
	if !utf8.ValidString(input) || strings.TrimSpace(input) == "" || len(input) > maxUserBytes {
		return rejected("message must contain 1 to 12288 bytes of UTF-8 text"), nil
	}
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if len(current.Inbox) >= maxInbox {
		return rejected("inbox is full"), nil
	}
	current.NextID++
	current.Inbox = append(current.Inbox, UserMessage{ID: current.NextID, Text: input})
	result := accepted(current.NextID)
	if current.Phase == idle {
		current.Phase = ready
		result.NextSteps = []dex.StepMovement{dex.MovementOf(beginTurn{}, nil)}
	}
	return result, conversation.Set(ctx, current)
}

func (*ConversationFlow) ChooseModel(ctx dex.Context, model string) (*dex.RPCResult[ActionReply], error) {
	if model != "fast" && model != "careful" {
		return rejected("model must be fast or careful"), nil
	}
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	current.Model = model
	return accepted(0), conversation.Set(ctx, current)
}

func (*ConversationFlow) DecideApproval(ctx dex.Context, input ApprovalInput) (*dex.RPCResult[ActionReply], error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Phase != awaitingApproval || current.Active.Pending.RequestID != input.RequestID {
		return rejected("approval request is no longer pending"), nil
	}
	active := current.Active
	reply := ActionReply{Accepted: true, TurnID: active.ID}
	if input.Approved {
		current.Phase = approved
		return &dex.RPCResult[ActionReply]{
			Output: reply, NextSteps: []dex.StepMovement{dex.MovementOf(admitEffect{}, active.ID)},
		}, conversation.Set(ctx, current)
	}
	active.recordTool(toolResult{RequestID: input.RequestID, Status: "denied", Output: "Employee denied the request."})
	current.Phase = routing
	return &dex.RPCResult[ActionReply]{
		Output: reply, NextSteps: []dex.StepMovement{dex.MovementOf(routeTool{}, active.ID)},
	}, conversation.Set(ctx, current)
}

func (*ConversationFlow) StopAnswer(ctx dex.Context, id int64) (*dex.RPCResult[ActionReply], error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Active == nil || current.Active.ID != id {
		return rejected("turn is no longer active"), nil
	}
	result := accepted(id)
	switch current.Phase {
	case effectDraining:
		return result, nil
	case effectRunning:
		current.Active.Status = "stopped"
		current.Phase = effectDraining
	case generating, routing, awaitingApproval, approved, readingTool:
		current.finish("stopped")
		result.NextSteps = []dex.StepMovement{dex.MovementOf(archiveTurn{}, id)}
		result.CancelSteps(generateAnswer{}, readTool{})
	default:
		return rejected("answer has already ended"), nil
	}
	return result, conversation.Set(ctx, current)
}

func (*ConversationFlow) ReadState(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	view := Snapshot{
		Employee: current.Employee, NextModel: current.Model, Phase: current.Phase,
		Waiting: append([]UserMessage{}, current.Inbox...), LastSequence: current.LastSequence,
		SummaryThrough: current.SummaryThrough,
	}
	if active := current.Active; active != nil {
		view.TurnID, view.ActiveModel, view.ModelRound = active.ID, active.Model, active.Round
		view.AnswerStatus, view.ActiveMessages = active.Status, active.Messages
		switch current.Phase {
		case awaitingApproval:
			view.Approval = active.Pending
		case effectRunning, effectDraining:
			view.InFlight = active.Pending
		}
	}
	return &dex.RPCResult[Snapshot]{Output: view}, nil
}

func (flow *ConversationFlow) ReadHistory(ctx dex.Context, query HistoryQuery) (*dex.RPCResult[HistoryPage], error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	page, err := flow.archive.page(ctx, ctx.RunID(), current.LastSequence, query)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[HistoryPage]{Output: page}, nil
}

func accepted(id int64) *dex.RPCResult[ActionReply] {
	return &dex.RPCResult[ActionReply]{Output: ActionReply{Accepted: true, TurnID: id}}
}

func rejected(reason string) *dex.RPCResult[ActionReply] {
	return &dex.RPCResult[ActionReply]{Output: ActionReply{Reason: reason}}
}

func (current state) at(id int64, want phase) bool {
	return current.Active != nil && current.Active.ID == id && current.Phase == want
}

func (active *turn) requestID(ctx dex.Context, index int) string {
	key := fmt.Sprintf("%s/%s/%d/%d/%d", ctx.FlowID(), ctx.RunID(), active.ID, active.Round, index)
	return fmt.Sprintf("travel-%x", sha256.Sum256([]byte(key)))
}

func (active *turn) recordTool(result toolResult) {
	call := active.Calls[active.CallIndex]
	active.Messages = append(active.Messages, Message{
		Role: "tool", Content: result.Output, ToolCallID: call.ID,
		RequestID: result.RequestID, ToolStatus: result.Status,
	})
	active.CallIndex++
	active.Pending = nil
}

func (current *state) finish(status string) {
	active := current.Active
	for active.CallIndex < len(active.Calls) {
		requestID := ""
		if active.Pending != nil {
			requestID = active.Pending.RequestID
		}
		active.recordTool(toolResult{RequestID: requestID, Status: "skipped", Output: "Tool was skipped because the answer ended."})
	}
	active.Calls = nil
	active.Status = status
	current.Phase = archiving
}

func (*ConversationFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ConversationFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func stateWriteOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteDurability:     dex.StepDurabilitySync,
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(conversation)},
	}
}

func remoteOptions(timeout time.Duration, attempts int32) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: timeout, HeartbeatTimeout: timeout,
		ExecuteDurability: dex.StepDurabilitySync,
		ExecuteRetry:      &dex.RetryPolicy{MaximumAttempts: attempts, TotalDuration: time.Duration(attempts) * (timeout + 5*time.Second)},
	}
}

// dex:group group-id:queue group-label:"Inbox"
// dex:explanation text:"Take the oldest waiting message and pin the model for its answer."
type beginTurn struct {
	dex.StepDefaultsNoWaitFor[dex.None]
}

func (beginTurn) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (beginTurn) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Phase != ready {
		return dex.DeadEnd(), nil
	}
	if len(current.Inbox) == 0 {
		current.Phase = idle
		return dex.DeadEnd(), conversation.Set(ctx, current)
	}
	next := current.Inbox[0]
	current.Inbox = current.Inbox[1:]
	current.Active = &turn{
		ID: next.ID, Number: current.ArchivedTurn + 1, Model: current.Model, Round: 1,
		Messages: []Message{{Role: "user", Content: next.Text}},
	}
	current.Phase = generating
	return dex.GoTo(generateAnswer{}, next.ID), conversation.Set(ctx, current)
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Generate the current model response and stream live text snapshots."
type generateAnswer struct {
	dex.StepDefaultsNoWaitFor[int64]
	services *Services
	archive  *Archive
}

func (generateAnswer) GetStepOptions() *dex.StepOptions {
	options := remoteOptions(100*time.Second, 3)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(failTurn{}, nil)
	return options
}

type answerResult struct {
	TurnID  int64   `json:"turn_id"`
	Round   int     `json:"round"`
	Message Message `json:"message"`
}

func (step generateAnswer) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, generating) {
		return dex.DeadEnd(), nil
	}
	active := current.Active
	history, err := step.archive.turns(ctx, ctx.RunID(), current.SummaryThrough, current.ArchivedTurn)
	if err != nil {
		return nil, err
	}
	event := LiveAnswer{TurnID: id, Round: active.Round, Attempt: ctx.Attempt(), Model: active.Model}
	if err := AnswerStream.Write(ctx, event); err != nil {
		return nil, err
	}
	lastSent := time.Time{}
	message, err := step.services.generate(ctx, active.Model, modelPrompt(current, history), func(text string) error {
		if time.Since(lastSent) < 80*time.Millisecond {
			return nil
		}
		event.Text = text
		lastSent = time.Now()
		return AnswerStream.Write(ctx, event)
	})
	if err != nil {
		return nil, err
	}
	if event.Text != message.Content {
		event.Text = message.Content
		if err := AnswerStream.Write(ctx, event); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(commitAnswer{}, answerResult{TurnID: id, Round: active.Round, Message: message}), nil
}

func modelPrompt(current state, history []turnMessages) []Message {
	messages := []Message{{
		Role: "system", Content: "You are the company travel assistant. Use the travel tools when needed. Explain when a request needs approval and report the actual tool outcomes.",
	}}
	if current.Summary != "" {
		messages = append(messages, Message{Role: "system", Content: "Earlier conversation summary:\n" + current.Summary})
	}
	// Count whole turns against the context budget to preserve assistant/tool pairs.
	recent := make([][]Message, len(history))
	budget := 64 << 10
	start := len(history)
	for i := len(history) - 1; i >= 0; i-- {
		recent[i] = modelMessages(history[i].messages, 2048)
		raw, _ := json.Marshal(recent[i])
		if len(raw) > budget && start < len(history) {
			break
		}
		start = i
		budget -= len(raw)
	}
	for _, batch := range recent[start:] {
		messages = append(messages, batch...)
	}
	return append(messages, modelMessages(current.Active.Messages, maxUserBytes)...)
}

func modelMessages(input []Message, contentLimit int) []Message {
	result := make([]Message, 0, len(input))
	for _, message := range input {
		message.RequestID, message.ToolStatus = "", ""
		message.Content = truncate(message.Content, contentLimit)
		result = append(result, message)
	}
	return result
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Save the assistant message and decide whether the turn needs tools."
type commitAnswer struct {
	dex.StepDefaultsNoWaitFor[answerResult]
}

func (commitAnswer) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (commitAnswer) Execute(ctx dex.Context, result answerResult) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(result.TurnID, generating) || current.Active.Round != result.Round {
		return dex.DeadEnd(), nil
	}
	active := current.Active
	active.Messages = append(active.Messages, result.Message)
	active.Calls, active.CallIndex = result.Message.ToolCalls, 0
	if len(active.Calls) == 0 {
		current.finish("completed")
		return dex.GoTo(archiveTurn{}, active.ID), conversation.Set(ctx, current)
	}
	if active.Round >= maxRounds {
		current.finish("tool_limit")
		active.Messages = append(active.Messages, Message{Role: "assistant", Content: "I reached the tool limit for this answer."})
		return dex.GoTo(archiveTurn{}, active.ID), conversation.Set(ctx, current)
	}
	current.Phase = routing
	return dex.GoTo(routeTool{}, active.ID), conversation.Set(ctx, current)
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Validate the next tool and persist a request for employee approval when required."
type routeTool struct {
	dex.StepDefaultsNoWaitFor[int64]
}

func (routeTool) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (routeTool) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, routing) {
		return dex.DeadEnd(), nil
	}
	active := current.Active
	if active.CallIndex == len(active.Calls) {
		active.Calls, active.CallIndex = nil, 0
		active.Round++
		current.Phase = generating
		return dex.GoTo(generateAnswer{}, id), conversation.Set(ctx, current)
	}
	call := active.Calls[active.CallIndex]
	spec, fields, err := validTool(call.Function)
	requestID := active.requestID(ctx, active.CallIndex)
	if err != nil {
		active.recordTool(toolResult{RequestID: requestID, Status: "invalid", Output: err.Error()})
		return dex.GoTo(routeTool{}, id), conversation.Set(ctx, current)
	}
	arguments, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	active.Pending = &Approval{
		RequestID: requestID, TurnID: id, Tool: spec.name, Arguments: arguments,
	}
	if spec.mutation {
		active.Pending.Reference = requestID
		current.Phase = awaitingApproval
		return dex.DeadEnd(), conversation.Set(ctx, current)
	}
	current.Phase = readingTool
	return dex.GoTo(readTool{}, id), conversation.Set(ctx, current)
}

type toolResult struct {
	TurnID    int64  `json:"turn_id"`
	RequestID string `json:"request_id"`
	Status    string `json:"status"`
	Output    string `json:"output"`
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Read flights or travel policy using the validated tool arguments."
type readTool struct {
	dex.StepDefaultsNoWaitFor[int64]
	services *Services
}

func (readTool) GetStepOptions() *dex.StepOptions {
	options := remoteOptions(20*time.Second, 3)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(failTurn{}, nil)
	return options
}

func (step readTool) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, readingTool) {
		return dex.DeadEnd(), nil
	}
	request := current.Active.Pending
	output, err := step.services.tool(ctx, *request, current.Employee, false)
	status := "succeeded"
	if err != nil {
		status, output = "failed", err.Error()
	}
	return dex.GoTo(commitTool{}, toolResult{TurnID: id, RequestID: request.RequestID, Status: status, Output: output}), nil
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Commit the exact approved card operation as in flight before dispatch."
type admitEffect struct {
	dex.StepDefaultsNoWaitFor[int64]
}

func (admitEffect) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (admitEffect) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, approved) {
		return dex.DeadEnd(), nil
	}
	current.Phase = effectRunning
	return dex.GoTo(runEffect{}, id), conversation.Set(ctx, current)
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Apply the approved request using its stable provider reference."
type runEffect struct {
	dex.StepDefaultsNoWaitFor[int64]
	services *Services
}

func (runEffect) GetStepOptions() *dex.StepOptions {
	options := remoteOptions(20*time.Second, 5)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(retryEffect{}, nil)
	return options
}

func (step runEffect) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, effectRunning) && !current.at(id, effectDraining) {
		return dex.DeadEnd(), nil
	}
	request := current.Active.Pending
	output, err := step.services.tool(ctx, *request, current.Employee, true)
	status := "succeeded"
	if err != nil {
		var response *providerError
		if !errors.As(err, &response) || response.Status < 400 || response.Status >= 500 ||
			response.Status == 408 || response.Status == 425 || response.Status == 429 {
			return nil, err
		}
		status, output = "failed", err.Error()
	}
	return dex.GoTo(commitTool{}, toolResult{TurnID: id, RequestID: request.RequestID, Status: status, Output: output}), nil
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Wait before reconciling an unresolved card operation with the same reference."
type retryEffect struct{ dex.StepDefaults }

func (retryEffect) WaitFor(_ dex.Context, _ int64) (*dex.Wait, error) {
	return dex.Until(dex.Timer(30 * time.Second)), nil
}

func (retryEffect) Execute(_ dex.Context, id int64) (*dex.StepDecision, error) {
	return dex.GoTo(runEffect{}, id), nil
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Save the tool outcome and either continue or archive a stopped answer."
type commitTool struct {
	dex.StepDefaultsNoWaitFor[toolResult]
}

func (commitTool) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (commitTool) Execute(ctx dex.Context, result toolResult) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	switch current.Phase {
	case readingTool, effectRunning, effectDraining:
	default:
		return dex.DeadEnd(), nil
	}
	active := current.Active
	if active.ID != result.TurnID || active.Pending.RequestID != result.RequestID {
		return dex.DeadEnd(), nil
	}
	active.recordTool(result)
	if current.Phase == effectDraining {
		current.finish("stopped")
		return dex.GoTo(archiveTurn{}, active.ID), conversation.Set(ctx, current)
	}
	current.Phase = routing
	return dex.GoTo(routeTool{}, active.ID), conversation.Set(ctx, current)
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"End a failed model or read-tool turn and preserve its committed messages."
type failTurn struct {
	dex.StepDefaultsNoWaitFor[int64]
}

func (failTurn) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (failTurn) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, generating) && !current.at(id, readingTool) {
		return dex.DeadEnd(), nil
	}
	current.finish("failed")
	current.Active.Messages = append(current.Active.Messages, Message{Role: "assistant", Content: "The travel assistant could not finish this answer. Please try again."})
	return dex.GoTo(archiveTurn{}, id), conversation.Set(ctx, current)
}

// dex:group group-id:history group-label:"Conversation history"
// dex:explanation text:"Save every message of the ended turn in the transcript."
type archiveTurn struct {
	dex.StepDefaultsNoWaitFor[int64]
	archive *Archive
}

func (archiveTurn) GetStepOptions() *dex.StepOptions {
	options := remoteOptions(20*time.Second, 5)
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(retryArchive{}, nil)
	return options
}

func (step archiveTurn) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, archiving) {
		return dex.DeadEnd(), nil
	}
	if err := step.archive.writeTurn(ctx, ctx.RunID(), current.LastSequence+1, current.Active); err != nil {
		return nil, err
	}
	return dex.GoTo(publishArchive{}, id), nil
}

// dex:group group-id:history group-label:"Conversation history"
// dex:explanation text:"Retry the same immutable transcript write after a storage outage."
type retryArchive struct{ dex.StepDefaults }

func (retryArchive) WaitFor(_ dex.Context, _ int64) (*dex.Wait, error) {
	return dex.Until(dex.Timer(30 * time.Second)), nil
}

func (retryArchive) Execute(_ dex.Context, id int64) (*dex.StepDecision, error) {
	return dex.GoTo(archiveTurn{}, id), nil
}

// dex:group group-id:history group-label:"Conversation history"
// dex:explanation text:"Advance the readable transcript watermark and resume the inbox."
type publishArchive struct {
	dex.StepDefaultsNoWaitFor[int64]
}

func (publishArchive) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (publishArchive) Execute(ctx dex.Context, id int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if !current.at(id, archiving) {
		return dex.DeadEnd(), nil
	}
	current.LastSequence += int64(len(current.Active.Messages))
	current.ArchivedTurn = current.Active.Number
	current.Active = nil
	if current.ArchivedTurn-current.SummaryThrough >= 2*recentTurns {
		current.Phase = summarizing
		return dex.GoTo(summarizeHistory{}, current.ArchivedTurn-recentTurns), conversation.Set(ctx, current)
	}
	current.Phase = ready
	return dex.GoTo(beginTurn{}, nil), conversation.Set(ctx, current)
}

// dex:group group-id:history group-label:"Conversation history"
// dex:explanation text:"Fold older turns into the rolling summary without removing transcript messages."
type summarizeHistory struct {
	dex.StepDefaultsNoWaitFor[int64]
	services *Services
	archive  *Archive
}

func (summarizeHistory) GetStepOptions() *dex.StepOptions {
	return remoteOptions(30*time.Second, 5)
}

type summaryResult struct {
	Through int64  `json:"through"`
	Text    string `json:"text"`
}

func (step summarizeHistory) Execute(ctx dex.Context, through int64) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Phase != summarizing || current.SummaryThrough >= through {
		return dex.DeadEnd(), nil
	}
	older, err := step.archive.turns(ctx, ctx.RunID(), current.SummaryThrough, through)
	if err != nil {
		return nil, err
	}
	var material strings.Builder
	material.WriteString(current.Summary)
	for _, past := range older {
		material.WriteString("\n")
		for _, message := range past.messages {
			line := fmt.Sprintf("\n%s: %s", message.Role, truncate(message.Content, 384))
			if len(message.ToolCalls) > 0 {
				for _, call := range message.ToolCalls {
					line += fmt.Sprintf(" [%s %s]", call.Function.Name, truncate(call.Function.Arguments, 256))
				}
			}
			material.WriteString(line)
		}
	}
	note, err := step.services.summarize(ctx, current.Model, truncate(material.String(), 48<<10))
	if err != nil {
		log.Printf("summary provider unavailable for %s: %v", ctx.FlowID(), err)
		// Keep a bounded extract of the prior summary and the new transcript.
		added := strings.TrimSpace(material.String()[len(current.Summary):])
		note = strings.TrimSpace(truncate(current.Summary, 2048) + "\n" + truncate(added, 2047))
	}
	return dex.GoTo(commitSummary{}, summaryResult{Through: through, Text: note}), nil
}

// dex:group group-id:history group-label:"Conversation history"
// dex:explanation text:"Commit the summary and its coverage before taking the next waiting turn."
type commitSummary struct {
	dex.StepDefaultsNoWaitFor[summaryResult]
}

func (commitSummary) GetStepOptions() *dex.StepOptions { return stateWriteOptions() }

func (commitSummary) Execute(ctx dex.Context, summary summaryResult) (*dex.StepDecision, error) {
	current, err := conversation.Get(ctx)
	if err != nil {
		return nil, err
	}
	if current.Phase != summarizing || current.SummaryThrough >= summary.Through {
		return dex.DeadEnd(), nil
	}
	current.Summary, current.SummaryThrough = summary.Text, summary.Through
	current.Phase = ready
	return dex.GoTo(beginTurn{}, nil), conversation.Set(ctx, current)
}
