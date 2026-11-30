package travel

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// One durable conversation per employee. Flow ID: ConversationFlowID(employee).
//
// State
//
//	history chunks + HistoryMeta   the full, pageable history and model summary
//	Turn                           the current answer: model, stop, approval, effect
//	UserMessages (Channel)         queued employee messages, answered FIFO
//	ApprovalDecisions (ChannelMap) one queue per tool call awaiting approval
//	AnswerText, TurnEvents         best-effort live output
var (
	EmployeeID      = dex.DefineAttribute[string]("employee-id")
	ModelPreference = dex.DefineAttribute[string]("model-preference")
	TurnAttr        = dex.DefineAttribute[Turn]("turn")
	HistoryMetaAttr = dex.DefineAttribute[HistoryMeta]("history-meta")
	Messages        = dex.DefineAttributeMap[HistoryChunk]("history-chunks")

	UserMessages      = dex.DefineChannel[QueuedMessage]("user-messages")
	ApprovalDecisions = dex.DefineChannelMap[ApprovalDecision]("approval-decisions")

	AnswerText = dex.DefineStream[string]("answer-text", 1<<20)
	TurnEvents = dex.DefineStream[TurnEvent]("turn-events", 1<<18)
)

// ConversationFlowID is the only place a Flow ID is derived from an employee.
func ConversationFlowID(employeeID string) string { return "travel-" + employeeID }

var employeePattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

func ValidEmployeeID(id string) bool { return employeePattern.MatchString(id) }

type TravelConversationFlow struct {
	dex.FlowDefaults
	services Services
}

func NewTravelConversationFlow(services Services) *TravelConversationFlow {
	return &TravelConversationFlow{services: services}
}

func (flow *TravelConversationFlow) GetSteps() []dex.StepDef {
	s := flow.services
	return []dex.StepDef{
		dex.DefineStartStep(StartConversation{}),
		dex.DefineStep(AwaitMessage{}),
		dex.DefineStep(CallModel{services: s}),
		dex.DefineStep(CommitModelOutput{}),
		dex.DefineStep(NextTool{}),
		dex.DefineStep(RunReadTool{services: s}),
		dex.DefineStep(AwaitApproval{}),
		dex.DefineStep(StartEffect{}),
		dex.DefineStep(ExecuteEffect{services: s}),
		dex.DefineStep(CommitToolResult{}),
		dex.DefineStep(ResolveStoppedTurn{}),
		dex.DefineStep(RecordTurnFailure{}),
		dex.DefineStep(RecordToolFailure{}),
		dex.DefineStep(RecordEffectUnknown{}),
		dex.DefineStep(CompactHistory{services: s}),
		dex.DefineStep(CommitSummary{}),
	}
}

func (*TravelConversationFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{EmployeeID, ModelPreference, TurnAttr, HistoryMetaAttr, Messages},
		Channels:   []dex.ChannelDef{UserMessages, ApprovalDecisions},
		Streams:    []dex.StreamDef{AnswerText, TurnEvents},
	}
}

func (flow *TravelConversationFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SendMessage, nil),
		dex.DefineRPC(flow.StopAnswer, &dex.RPCOptions{
			IsTransactional: true,
			LockAttributes:  []dex.AttributeLock{dex.LockAttribute(TurnAttr)},
		}),
		dex.DefineRPC(flow.DecideApproval, &dex.RPCOptions{
			IsTransactional: true,
			LockAttributes:  []dex.AttributeLock{dex.LockAttribute(TurnAttr)},
		}),
		dex.DefineRPC(flow.SetModelPreference, nil),
		dex.DefineRPC(flow.GetSnapshot, &dex.RPCOptions{
			LoadAttributeMapInstances: []dex.AttributeMapLoad{Messages.Load(currentChunk)},
			LoadChannels:              []dex.ChannelDef{UserMessages},
		}),
		// Invoked with RPCInvokeOptions that load exactly the requested chunk.
		dex.DefineRPC(flow.GetHistoryPage, &dex.RPCOptions{
			LoadAttributeMapInstances: []dex.AttributeMapLoad{Messages.Load(currentChunk)},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

// SendMessage queues a message. It only validates and publishes, so any number
// of concurrent sends never conflict; the Channel keeps them in sent order.
func (*TravelConversationFlow) SendMessage(ctx dex.Context, input SendMessageInput) (*dex.RPCResult[SendMessageResult], error) {
	text := strings.TrimSpace(input.Text)
	switch {
	case input.MessageID == "":
		return &dex.RPCResult[SendMessageResult]{Output: SendMessageResult{Reason: "messageId is required"}}, nil
	case text == "":
		return &dex.RPCResult[SendMessageResult]{Output: SendMessageResult{Reason: "empty message"}}, nil
	case len(text) > MaxMessageLen:
		return &dex.RPCResult[SendMessageResult]{Output: SendMessageResult{Reason: "message too long"}}, nil
	}
	if err := UserMessages.Publish(ctx, QueuedMessage{MessageID: input.MessageID, Text: text}); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SendMessageResult]{Output: SendMessageResult{Accepted: true}}, nil
}

// StopAnswer ends the current answer now. It cancels only Steps that have no
// external effect (model call, read tools, approval wait). A booking or
// cancellation whose Effect marker is set is never cancelled: its commit Step
// sees StopRequested and closes the answer after keeping the result.
func (*TravelConversationFlow) StopAnswer(ctx dex.Context, input StopInput) (*dex.RPCResult[StopResult], error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(input.TurnID) {
		return &dex.RPCResult[StopResult]{Output: StopResult{Status: "no-active-answer"}}, nil
	}
	turn.StopRequested = true
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return nil, err
	}
	if turn.Effect != "" {
		return &dex.RPCResult[StopResult]{Output: StopResult{Status: "stopped-after-effect"}}, nil
	}
	result := &dex.RPCResult[StopResult]{
		Output:    StopResult{Status: "stopping"},
		NextSteps: []dex.StepMovement{dex.MovementOf(ResolveStoppedTurn{}, TurnRef{TurnID: turn.ID})},
	}
	return result.CancelSteps(CallModel{}, RunReadTool{}, AwaitApproval{}), nil
}

// DecideApproval records the employee's decision on one exact request.
func (*TravelConversationFlow) DecideApproval(ctx dex.Context, input DecideApprovalInput) (*dex.RPCResult[DecideApprovalResult], error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	reply := func(status string) (*dex.RPCResult[DecideApprovalResult], error) {
		return &dex.RPCResult[DecideApprovalResult]{Output: DecideApprovalResult{Status: status}}, nil
	}
	approval := turn.Approval
	if turn.Phase != PhaseActive || turn.StopRequested || approval == nil || approval.CallID != input.CallID {
		return reply("stale")
	}
	if approval.Digest != input.RequestDigest {
		return reply("mismatch")
	}
	if approval.Decided {
		return reply("already-decided")
	}
	approval.Decided = true
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return nil, err
	}
	if err := ApprovalDecisions.Publish(ctx, input.CallID, ApprovalDecision{Approved: input.Approved}); err != nil {
		return nil, err
	}
	return reply("accepted")
}

// SetModelPreference changes the model. The answer in progress keeps the model
// it started with (copied into Turn); the next answer uses the new one.
func (*TravelConversationFlow) SetModelPreference(ctx dex.Context, input SetModelInput) (*dex.RPCResult[SetModelResult], error) {
	if input.Model != ModelFast && input.Model != ModelCareful {
		return &dex.RPCResult[SetModelResult]{Output: SetModelResult{Reason: "model must be fast or careful"}}, nil
	}
	if err := ModelPreference.Set(ctx, input.Model); err != nil {
		return nil, err
	}
	return &dex.RPCResult[SetModelResult]{Output: SetModelResult{Accepted: true}}, nil
}

// GetSnapshot is the one read a screen needs after a reload: the newest page,
// the answer state with any waiting approval, and the queued messages.
func (*TravelConversationFlow) GetSnapshot(ctx dex.Context, _ dex.None) (*dex.RPCResult[Snapshot], error) {
	pref, err := getOrZero(ctx, ModelPreference.Get)
	if err != nil {
		return nil, err
	}
	if pref == "" {
		pref = ModelFast
	}
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return nil, err
	}
	latest, err := pageFromChunk(ctx, currentChunk)
	if err != nil {
		return nil, err
	}
	pending, err := UserMessages.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	queued := make([]QueuedMessage, 0, len(pending))
	for _, message := range pending {
		queued = append(queued, message.Value)
	}
	return &dex.RPCResult[Snapshot]{Output: Snapshot{
		ModelPreference: pref, Turn: turn, NextSeq: meta.NextSeq, SummaryThrough: meta.SummaryThrough, Latest: latest, Queued: queued,
	}}, nil
}

// GetHistoryPage returns one archived chunk, newest first. The caller loads
// exactly that chunk with RPCInvokeOptions (see HistoryPageLoad).
func (*TravelConversationFlow) GetHistoryPage(ctx dex.Context, token string) (*dex.RPCResult[HistoryPage], error) {
	page, err := pageFromChunk(ctx, token)
	if err != nil {
		return &dex.RPCResult[HistoryPage]{Output: HistoryPage{Token: token, Messages: []Message{}}}, nil
	}
	return &dex.RPCResult[HistoryPage]{Output: page}, nil
}

// HistoryPageLoad is the invocation option that loads one chunk, or an error
// for a malformed token (so no arbitrary instance name is ever requested).
func HistoryPageLoad(token string) (dex.RPCInvokeOptions, error) {
	if token != currentChunk && !tokenPattern.MatchString(token) {
		return dex.RPCInvokeOptions{}, errors.New("invalid history page token")
	}
	return dex.RPCInvokeOptions{LoadAttributeMapInstances: []dex.AttributeMapLoad{Messages.Load(token)}}, nil
}

func (*TravelConversationFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:field attribute-key:employee-id value-type:string editable:false description:"Employee" ui-slot:title
// dex:field attribute-key:model-preference value-type:string editable:false description:"Model for the next answer"
func (*TravelConversationFlow) GetDexDisplay(ctx dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	employee, err := getOrZero(ctx, EmployeeID.Get)
	if err != nil {
		return nil, err
	}
	pref, err := getOrZero(ctx, ModelPreference.Get)
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[map[string]any]{Output: map[string]any{
		"employee-id":      employee,
		"model-preference": pref,
	}}, nil
}

// The answer loop:
//
//	AwaitMessage -> CallModel -> CommitModelOutput -> NextTool
//	  NextTool -> RunReadTool -> CommitToolResult -> NextTool ...
//	  NextTool -> AwaitApproval -> StartEffect -> ExecuteEffect -> CommitToolResult
//	  (no more calls) -> CallModel ... -> answer done -> CompactHistory -> AwaitMessage
//
// Effect-free Steps that wait or run long (CallModel, RunReadTool,
// AwaitApproval) hold no lock, so Stop can cancel them and RPCs never
// conflict with them. Short commit Steps hold the Turn and history locks.
// Every Step carries the turn ID and checks the Turn under lock, so a Step
// from an ended answer ends as a dead end.

func historyLocks() []dex.AttributeLock {
	return []dex.AttributeLock{dex.LockAttribute(TurnAttr), dex.LockAttribute(HistoryMetaAttr)}
}

func historyLoads() []dex.AttributeMapLoad {
	return []dex.AttributeMapLoad{Messages.Load(currentChunk), Messages.Load(prevChunk)}
}

func commitOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             30 * time.Second,
		ExecuteLockAttributes:            historyLocks(),
		ExecuteLoadAttributeMapInstances: historyLoads(),
	}
}

// closeTurn ends the answer: a canceled result for every call without one,
// an optional closing note, then the idle state. Idempotent per turn because
// callers check isActive under the Turn lock first.
func closeTurn(ctx dex.Context, turn Turn, kind, note string) error {
	var closing []Message
	for _, state := range turn.Calls {
		if !state.Done {
			closing = append(closing, Message{Role: "tool", TurnID: turn.ID, ToolCallID: state.Call.ID, Text: `{"status":"canceled"}`})
		}
	}
	if note != "" {
		closing = append(closing, Message{Role: "assistant", TurnID: turn.ID, Text: note})
	}
	if len(closing) > 0 {
		if err := appendMessages(ctx, closing...); err != nil {
			return err
		}
	}
	turn.Phase, turn.Calls, turn.Approval, turn.Effect, turn.StopRequested = PhaseIdle, nil, nil, "", false
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return err
	}
	return TurnEvents.Write(ctx, TurnEvent{TurnID: turn.ID, Kind: kind})
}

// recordToolResult stores one call's result. When the employee pressed Stop
// it also ends the answer, after keeping the result. closed reports that.
func recordToolResult(ctx dex.Context, turn Turn, callID, result string) (closed bool, err error) {
	for i := range turn.Calls {
		if turn.Calls[i].Call.ID != callID || turn.Calls[i].Done {
			continue
		}
		if err := appendMessages(ctx, Message{Role: "tool", TurnID: turn.ID, ToolCallID: callID, Text: result}); err != nil {
			return false, err
		}
		turn.Calls[i].Done = true
	}
	if turn.Effect == callID {
		turn.Effect = ""
	}
	turn.Approval = nil
	if turn.StopRequested {
		return true, closeTurn(ctx, turn, "stopped", "Answer stopped by the employee.")
	}
	return false, TurnAttr.Set(ctx, turn)
}

func requestDigest(call ToolCall) string {
	var compact bytes.Buffer
	if err := json.Compact(&compact, call.Args); err != nil {
		compact.Reset()
		compact.Write(call.Args)
	}
	sum := sha256.Sum256([]byte(call.Name + "\n" + compact.String()))
	return hex.EncodeToString(sum[:])
}

// ---------------------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Record the employee and start waiting for messages."
type StartConversation struct {
	dex.StepDefaultsNoWaitFor[StartInput]
}

func (StartConversation) Execute(ctx dex.Context, input StartInput) (*dex.StepDecision, error) {
	if err := EmployeeID.Set(ctx, input.EmployeeID); err != nil {
		return nil, err
	}
	if err := ModelPreference.Set(ctx, ModelFast); err != nil {
		return nil, err
	}
	if err := HistoryMetaAttr.Set(ctx, HistoryMeta{}); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitMessage{}, nil), nil
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Take the oldest queued message, save it, and open an answer with the model chosen now."
type AwaitMessage struct {
	dex.StepDefaults
}

func (AwaitMessage) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (AwaitMessage) WaitFor(_ dex.Context, _ dex.None) (*dex.Wait, error) {
	return dex.Until(UserMessages.ForOne()), nil
}

func (AwaitMessage) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	queued, err := UserMessages.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return nil, err
	}
	model, err := getOrZero(ctx, ModelPreference.Get)
	if err != nil {
		return nil, err
	}
	if model != ModelCareful {
		model = ModelFast
	}
	turnID := fmt.Sprintf("t%012d", meta.NextSeq)
	if err := appendMessages(ctx, Message{Role: "user", TurnID: turnID, Text: queued[0].Text, MessageID: queued[0].MessageID}); err != nil {
		return nil, err
	}
	if err := TurnAttr.Set(ctx, Turn{ID: turnID, Phase: PhaseActive, Model: model}); err != nil {
		return nil, err
	}
	if err := TurnEvents.Write(ctx, TurnEvent{TurnID: turnID, Kind: "started"}); err != nil {
		return nil, err
	}
	return dex.GoTo(CallModel{}, TurnRef{TurnID: turnID}), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Call the model with the summary and recent messages and stream the text as it is written."
type CallModel struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
	services Services
}

func (CallModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             3 * time.Minute,
		HeartbeatTimeout:                 time.Minute,
		ExecuteRetry:                     &dex.RetryPolicy{MaximumAttempts: 3, InitialInterval: time.Second},
		ExecuteFailure:                   dex.ProceedToOnExecuteFailure(RecordTurnFailure{}, nil),
		ExecuteLoadAttributeMapInstances: historyLoads(),
	}
}

func (step CallModel) Execute(ctx dex.Context, ref TurnRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(ref.TurnID) || turn.StopRequested {
		return dex.DeadEnd(), nil
	}
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return nil, err
	}
	recent, err := recentMessages(ctx, meta, ModelWindow)
	if err != nil {
		return nil, err
	}
	text, err := dex.NewBufferedTextStream(ctx, AnswerText)
	if err != nil {
		return nil, err
	}
	var writeErr error
	response, err := step.services.Model.Generate(ctx, ModelRequest{
		Model: turn.Model, System: SystemPrompt, Summary: meta.Summary, Messages: recent,
	}, func(delta string) {
		if err := text.Write(delta); err != nil && writeErr == nil {
			writeErr = err
		}
	})
	if err != nil {
		return nil, err
	}
	if writeErr != nil {
		return nil, writeErr
	}
	return dex.GoTo(CommitModelOutput{}, ModelOutput{TurnID: ref.TurnID, Text: response.Text, ToolCalls: response.ToolCalls}), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Save the model's message, then finish the answer or move on to its tool calls."
type CommitModelOutput struct {
	dex.StepDefaultsNoWaitFor[ModelOutput]
}

func (CommitModelOutput) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (CommitModelOutput) Execute(ctx dex.Context, output ModelOutput) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(output.TurnID) {
		return dex.DeadEnd(), nil
	}
	if turn.StopRequested {
		if err := closeTurn(ctx, turn, "stopped", "Answer stopped by the employee."); err != nil {
			return nil, err
		}
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	turn.ModelCalls++
	calls := make([]ToolCall, len(output.ToolCalls))
	for i, call := range output.ToolCalls {
		call.ID = fmt.Sprintf("%s-c%d-%d", turn.ID, turn.ModelCalls, i)
		calls[i] = call
	}
	if err := appendMessages(ctx, Message{Role: "assistant", TurnID: turn.ID, Text: output.Text, ToolCalls: calls}); err != nil {
		return nil, err
	}
	if len(calls) == 0 {
		if err := closeTurn(ctx, turn, "finished", ""); err != nil {
			return nil, err
		}
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	if turn.ModelCalls >= MaxModelCalls {
		turn.Calls = nil
		for _, call := range calls {
			turn.Calls = append(turn.Calls, CallState{Call: call})
		}
		if err := closeTurn(ctx, turn, "failed", "I stopped because this request needed too many steps."); err != nil {
			return nil, err
		}
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	for _, call := range calls {
		turn.Calls = append(turn.Calls, CallState{Call: call})
	}
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return nil, err
	}
	return dex.GoTo(NextTool{}, TurnRef{TurnID: turn.ID}), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Pick the next tool call: read tools run at once, booking and cancelling ask for approval first."
type NextTool struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (NextTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:  30 * time.Second,
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(TurnAttr)},
	}
}

func (NextTool) Execute(ctx dex.Context, ref TurnRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(ref.TurnID) || turn.StopRequested {
		return dex.DeadEnd(), nil
	}
	for _, state := range turn.Calls {
		if state.Done {
			continue
		}
		call := state.Call
		callRef := CallRef{TurnID: turn.ID, Call: call}
		switch {
		case call.Name == ToolSearchFlights || call.Name == ToolReadPolicy:
			return dex.GoTo(RunReadTool{}, callRef), nil
		case needsApproval(call.Name):
			turn.Approval = &PendingApproval{CallID: call.ID, Tool: call.Name, Args: call.Args, Digest: requestDigest(call)}
			if err := TurnAttr.Set(ctx, turn); err != nil {
				return nil, err
			}
			if err := TurnEvents.Write(ctx, TurnEvent{TurnID: turn.ID, Kind: "approval-requested"}); err != nil {
				return nil, err
			}
			return dex.GoTo(AwaitApproval{}, callRef), nil
		default:
			return dex.GoTo(CommitToolResult{}, ToolOutcome{TurnID: turn.ID, CallID: call.ID, Result: `{"error":"unknown tool"}`}), nil
		}
	}
	return dex.GoTo(CallModel{}, TurnRef{TurnID: turn.ID}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Run a read-only tool: flight search or the travel policy."
type RunReadTool struct {
	dex.StepDefaultsNoWaitFor[CallRef]
	services Services
}

func (RunReadTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, InitialInterval: time.Second},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordToolFailure{}, nil),
	}
}

func (step RunReadTool) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	result, err := runReadTool(ctx, step.services.Travel, ref.Call)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(CommitToolResult{}, ToolOutcome{TurnID: ref.TurnID, CallID: ref.Call.ID, Result: result}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Wait, without holding any lock, for the employee to approve or decline the exact request."
type AwaitApproval struct {
	dex.StepDefaults
}

func (AwaitApproval) WaitFor(_ dex.Context, ref CallRef) (*dex.Wait, error) {
	return dex.Until(ApprovalDecisions.ForOne(ref.Call.ID)), nil
}

func (AwaitApproval) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	decisions, err := ApprovalDecisions.GetConditionResults(ctx, ref.Call.ID)
	if err != nil {
		return nil, err
	}
	if !decisions[0].Approved {
		return dex.GoTo(CommitToolResult{}, ToolOutcome{
			TurnID: ref.TurnID, CallID: ref.Call.ID,
			Result: `{"status":"declined","message":"The employee declined this request."}`,
		}), nil
	}
	return dex.GoTo(StartEffect{}, ref), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Mark the approved booking or cancellation as started, which Stop can no longer cancel."
type StartEffect struct {
	dex.StepDefaultsNoWaitFor[CallRef]
}

func (StartEffect) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:  30 * time.Second,
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(TurnAttr)},
	}
}

func (StartEffect) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	approval := turn.Approval
	if !turn.isActive(ref.TurnID) || turn.StopRequested || approval == nil || !approval.Decided || approval.CallID != ref.Call.ID {
		return dex.DeadEnd(), nil
	}
	turn.Effect = ref.Call.ID
	if err := TurnAttr.Set(ctx, turn); err != nil {
		return nil, err
	}
	// The call that runs is the one the employee approved, taken from the
	// approval record, never from anything that arrived later.
	approved := ToolCall{ID: approval.CallID, Name: approval.Tool, Args: approval.Args}
	return dex.GoTo(ExecuteEffect{}, CallRef{TurnID: ref.TurnID, Call: approved}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Book or cancel through the booking service with one reference per approved call, so a repeat never charges twice."
type ExecuteEffect struct {
	dex.StepDefaultsNoWaitFor[CallRef]
	services Services
}

func (ExecuteEffect) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		// Every retry reuses the same reference, so the service does the
		// effect once. When retries run out the outcome is recorded as unknown.
		ExecuteRetry:      &dex.RetryPolicy{MaximumAttempts: 5, InitialInterval: time.Second, BackoffCoefficient: 2},
		ExecuteFailure:    dex.ProceedToOnExecuteFailure(RecordEffectUnknown{}, nil),
		ExecuteDurability: dex.StepDurabilitySync,
	}
}

func effectReference(flowID, callID string) string { return flowID + "/" + callID }

func (step ExecuteEffect) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	result, err := runEffectTool(ctx, step.services.Booking, effectReference(ctx.FlowID(), ref.Call.ID), ref.Call)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(CommitToolResult{}, ToolOutcome{TurnID: ref.TurnID, CallID: ref.Call.ID, Result: result}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Save a tool result, then continue the answer, or end it if the employee pressed Stop."
type CommitToolResult struct {
	dex.StepDefaultsNoWaitFor[ToolOutcome]
}

func (CommitToolResult) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (CommitToolResult) Execute(ctx dex.Context, outcome ToolOutcome) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(outcome.TurnID) {
		return dex.DeadEnd(), nil
	}
	closed, err := recordToolResult(ctx, turn, outcome.CallID, outcome.Result)
	if err != nil {
		return nil, err
	}
	if closed {
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	return dex.GoTo(NextTool{}, TurnRef{TurnID: outcome.TurnID}), nil
}

// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"End a stopped answer: keep what was saved, cancel calls that never started, and return to waiting."
type ResolveStoppedTurn struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (ResolveStoppedTurn) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (ResolveStoppedTurn) Execute(ctx dex.Context, ref TurnRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	// A started booking or cancellation finishes first; its commit ends the answer.
	if !turn.isActive(ref.TurnID) || turn.Effect != "" {
		return dex.DeadEnd(), nil
	}
	if err := closeTurn(ctx, turn, "stopped", "Answer stopped by the employee."); err != nil {
		return nil, err
	}
	return dex.GoTo(CompactHistory{}, nil), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Record that the model could not answer and return to waiting."
type RecordTurnFailure struct {
	dex.StepDefaultsNoWaitFor[TurnRef]
}

func (RecordTurnFailure) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (RecordTurnFailure) Execute(ctx dex.Context, ref TurnRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(ref.TurnID) {
		return dex.DeadEnd(), nil
	}
	if err := closeTurn(ctx, turn, "failed", "I could not produce an answer because the model was unavailable. Please send your message again."); err != nil {
		return nil, err
	}
	return dex.GoTo(CompactHistory{}, nil), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Record that a read-only tool failed so the model can carry on."
type RecordToolFailure struct {
	dex.StepDefaultsNoWaitFor[CallRef]
}

func (RecordToolFailure) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (RecordToolFailure) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(ref.TurnID) {
		return dex.DeadEnd(), nil
	}
	closed, err := recordToolResult(ctx, turn, ref.Call.ID, `{"error":"the tool is unavailable"}`)
	if err != nil {
		return nil, err
	}
	if closed {
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	return dex.GoTo(NextTool{}, TurnRef{TurnID: ref.TurnID}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Record that the outcome of a booking or cancellation is unknown, with its reference, and never repeat it."
type RecordEffectUnknown struct {
	dex.StepDefaultsNoWaitFor[CallRef]
}

func (RecordEffectUnknown) GetStepOptions() *dex.StepOptions { return commitOptions() }

func (RecordEffectUnknown) Execute(ctx dex.Context, ref CallRef) (*dex.StepDecision, error) {
	turn, err := getOrZero(ctx, TurnAttr.Get)
	if err != nil {
		return nil, err
	}
	if !turn.isActive(ref.TurnID) {
		return dex.DeadEnd(), nil
	}
	result, err := json.Marshal(map[string]string{
		"status":    "unknown",
		"reference": effectReference(ctx.FlowID(), ref.Call.ID),
		"message":   "The booking service did not confirm the result. It may or may not have been applied. Do not retry; ask travel support to check this reference.",
	})
	if err != nil {
		return nil, err
	}
	closed, err := recordToolResult(ctx, turn, ref.Call.ID, string(result))
	if err != nil {
		return nil, err
	}
	if closed {
		return dex.GoTo(CompactHistory{}, nil), nil
	}
	return dex.GoTo(NextTool{}, TurnRef{TurnID: ref.TurnID}), nil
}

// dex:group group-id:memory group-label:"Memory"
// dex:explanation text:"When enough messages are unsummarized, fold the older ones into the summary the model receives."
type CompactHistory struct {
	dex.StepDefaultsNoWaitFor[dex.None]
	services Services
}

func (CompactHistory) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             2 * time.Minute,
		HeartbeatTimeout:                 time.Minute,
		ExecuteRetry:                     &dex.RetryPolicy{MaximumAttempts: 3, InitialInterval: time.Second},
		ExecuteLoadAttributeMapInstances: historyLoads(),
	}
}

func (step CompactHistory) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return nil, err
	}
	if meta.NextSeq-meta.SummaryThrough <= CompactAfter {
		return dex.GoTo(AwaitMessage{}, nil), nil
	}
	through := meta.NextSeq - KeepRecent
	window, err := recentMessages(ctx, meta, 0)
	if err != nil {
		return nil, err
	}
	var older []Message
	for _, message := range window {
		if message.Seq < through {
			older = append(older, message)
		}
	}
	summary, err := step.services.Summarizer.Summarize(ctx, meta.Summary, older)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(CommitSummary{}, SummaryOutput{Summary: summary, Through: through}), nil
}

// dex:group group-id:memory group-label:"Memory"
// dex:explanation text:"Save the new summary and the range it covers; the full history is kept."
type CommitSummary struct {
	dex.StepDefaultsNoWaitFor[SummaryOutput]
}

func (CommitSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:  30 * time.Second,
		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(HistoryMetaAttr)},
	}
}

func (CommitSummary) Execute(ctx dex.Context, output SummaryOutput) (*dex.StepDecision, error) {
	meta, err := getOrZero(ctx, HistoryMetaAttr.Get)
	if err != nil {
		return nil, err
	}
	if output.Through > meta.SummaryThrough {
		meta.Summary, meta.SummaryThrough = output.Summary, output.Through
		if err := HistoryMetaAttr.Set(ctx, meta); err != nil {
			return nil, err
		}
	}
	return dex.GoTo(AwaitMessage{}, nil), nil
}
