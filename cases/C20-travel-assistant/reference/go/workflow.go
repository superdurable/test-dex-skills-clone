package travelassistant

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// Message roles.
const (
	RoleUser      = "user"
	RoleAssistant = "assistant"
	RoleTool      = "tool"
)

// Tool result outcomes.
const (
	OutcomeDone           = "done"
	OutcomeFailed         = "failed"
	OutcomeDeclined       = "declined"
	OutcomeCanceled       = "canceled"
	OutcomeOutcomeUnknown = "outcome_unknown"
)

// Turn statuses.
const (
	TurnRunning   = "running"
	TurnCompleted = "completed"
	TurnStopped   = "stopped"
	TurnFailed    = "failed"
)

// Progress of one pending tool call.
const (
	CallPlanned          = "planned"
	CallAwaitingApproval = "awaiting_approval"
	CallRunning          = "running"
)

const (
	// CurrentChunkKey is the message chunk that receives appends.
	CurrentChunkKey = "current"
	// MessageChunkSize is the number of messages per archived chunk.
	MessageChunkSize = 100
)

// ConversationMessage is one provider-neutral message of the conversation.
type ConversationMessage struct {
	Sequence   uint64     `json:"sequence"`
	TurnID     string     `json:"turnId"`
	Role       string     `json:"role"`
	Text       string     `json:"text"`
	ToolCalls  []ToolCall `json:"toolCalls,omitempty"`
	ToolCallID string     `json:"toolCallId,omitempty"`
	ToolName   string     `json:"toolName,omitempty"`
	Outcome    string     `json:"outcome,omitempty"`
}

// RequestedToolCall is a tool call as the model asks for it, before it has an ID.
type RequestedToolCall struct {
	ToolName  string            `json:"toolName"`
	Arguments map[string]string `json:"arguments"`
}

// ToolCall is a persisted tool call with a stable ID, which is also the booking reference.
type ToolCall struct {
	CallID    string            `json:"callId"`
	TurnID    string            `json:"turnId"`
	ToolName  string            `json:"toolName"`
	Arguments map[string]string `json:"arguments"`
}

// PendingToolCall is a call of the current turn that has no result yet.
type PendingToolCall struct {
	Call     ToolCall `json:"call"`
	Progress string   `json:"progress"`
}

// TravelTurn is the state of one answer to one user message.
type TravelTurn struct {
	TurnID        string `json:"turnId"`
	ModelChoice   string `json:"modelChoice"`
	Status        string `json:"status"`
	StopRequested bool   `json:"stopRequested"`
}

// ConversationState is the small state record that indexes the chunked message map.
type ConversationState struct {
	NextSequence              uint64            `json:"nextSequence"`
	CurrentChunkFirstSequence uint64            `json:"currentChunkFirstSequence"`
	LatestArchivedChunkToken  string            `json:"latestArchivedChunkToken,omitempty"`
	SummarizedThroughSequence uint64            `json:"summarizedThroughSequence"`
	Summary                   string            `json:"summary,omitempty"`
	CurrentTurn               *TravelTurn       `json:"currentTurn,omitempty"`
	PendingToolCalls          []PendingToolCall `json:"pendingToolCalls,omitempty"`
}

// MessageChunk holds up to MessageChunkSize messages in sequence order.
type MessageChunk struct {
	Messages []ConversationMessage `json:"messages"`
}

// UserMessage is one message the employee sent.
type UserMessage struct {
	Text string `json:"text"`
}

// ToolCallDecision is the employee's answer to one pending approval.
type ToolCallDecision struct {
	CallID     string `json:"callId"`
	IsApproved bool   `json:"isApproved"`
}

// ModelReply carries a finished model answer to the Step that commits it.
type ModelReply struct {
	TurnID    string              `json:"turnId"`
	Text      string              `json:"text"`
	ToolCalls []RequestedToolCall `json:"toolCalls,omitempty"`
}

// ToolResult carries a finished tool call to the Step that records it.
type ToolResult struct {
	Call    ToolCall `json:"call"`
	Outcome string   `json:"outcome"`
	Content string   `json:"content"`
}

// CompactionRequest names the archived chunk to fold into the summary.
type CompactionRequest struct {
	TurnID     string `json:"turnId"`
	ChunkToken string `json:"chunkToken"`
	// Set by the summarizing Step; nil when its failure route reaches the commit.
	Summary                   *string `json:"summary,omitempty"`
	SummarizedThroughSequence uint64  `json:"summarizedThroughSequence,omitempty"`
}

// HistoryPageRequest selects one page; an empty token is the newest page.
type HistoryPageRequest struct {
	PageToken string `json:"pageToken"`
}

// HistoryPage is one chunk of messages, newest first.
type HistoryPage struct {
	PageToken     string                `json:"pageToken"`
	Messages      []ConversationMessage `json:"messages"`
	NextPageToken string                `json:"nextPageToken,omitempty"`
}

// ConversationSnapshot is what the employee's screen loads after a reload.
type ConversationSnapshot struct {
	ModelChoice       string                `json:"modelChoice"`
	CurrentTurn       *TravelTurn           `json:"currentTurn,omitempty"`
	RecentMessages    []ConversationMessage `json:"recentMessages"`
	OlderPageToken    string                `json:"olderPageToken,omitempty"`
	PendingApproval   *ToolCall             `json:"pendingApproval,omitempty"`
	QueuedMessages    []string              `json:"queuedMessages"`
	PendingToolCalls  []PendingToolCall     `json:"pendingToolCalls,omitempty"`
	SummarizedThrough uint64                `json:"summarizedThrough"`
}

var (
	ConversationStateAttribute = dex.DefineAttribute[ConversationState]("conversation-state")
	ModelChoiceAttribute       = dex.DefineAttribute[string]("model-choice")
	PendingApprovalAttribute   = dex.DefineAttribute[ToolCall]("pending-approval")
	ConversationMessages       = dex.DefineAttributeMap[MessageChunk]("conversation-messages")

	UserMessages = dex.DefineChannel[UserMessage]("user-messages")
	// Keyed by tool-call ID, so an approval releases only its own call.
	ToolApprovals = dex.DefineChannelMap[ToolCallDecision]("tool-approvals")

	AnswerText = dex.DefineStream[string]("answer-text", 1<<20)
)

// turnStateLocks is shared by the Stop RPC and every Step that writes turn state.
var turnStateLocks = []dex.AttributeLock{
	dex.LockAttribute(ConversationStateAttribute),
	dex.LockAttribute(PendingApprovalAttribute),
	dex.LockAttributeMap(ConversationMessages, CurrentChunkKey),
}

var currentChunkLoad = []dex.AttributeMapLoad{ConversationMessages.Load(CurrentChunkKey)}

// TravelAssistantFlow is one employee's travel conversation, open for years.
type TravelAssistantFlow struct {
	dex.FlowDefaults
	model    TravelLanguageModel
	services TravelServices
}

// NewTravelAssistantFlow builds the Flow with its language model and travel services.
func NewTravelAssistantFlow(model TravelLanguageModel, services TravelServices) *TravelAssistantFlow {
	return &TravelAssistantFlow{model: model, services: services}
}

func (flow *TravelAssistantFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(AwaitUserMessage{}),
		dex.DefineStep(CompactConversationHistory{flow: flow}),
		dex.DefineStep(CommitConversationSummary{}),
		dex.DefineStep(CallTravelModel{flow: flow}),
		dex.DefineStep(RecordModelFailure{}),
		dex.DefineStep(CommitModelReply{}),
		dex.DefineStep(RouteNextToolCall{}),
		dex.DefineStep(RunReadOnlyTool{flow: flow}),
		dex.DefineStep(AwaitToolApproval{}),
		dex.DefineStep(RunCardTool{flow: flow}),
		dex.DefineStep(RecordToolResult{}),
		dex.DefineStep(RecordToolFailure{}),
		dex.DefineStep(ResolveStoppedTurn{}),
	}
}

func (flow *TravelAssistantFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SendUserMessage, nil),
		dex.DefineRPC(flow.DecideToolCall, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(PendingApprovalAttribute)},
		}),
		dex.DefineRPC(flow.StopCurrentTurn, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(ConversationStateAttribute)},
		}),
		dex.DefineRPC(flow.SetModelChoice, nil),
		// No static load: the caller loads only the chunk that the page token names.
		dex.DefineRPC(flow.GetHistoryPage, nil),
		dex.DefineRPC(flow.GetConversationSnapshot, &dex.RPCOptions{
			LoadAttributeMapInstances: currentChunkLoad,
			LoadChannels:              []dex.ChannelDef{UserMessages},
		}),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*TravelAssistantFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{
			ConversationStateAttribute, ModelChoiceAttribute, PendingApprovalAttribute, ConversationMessages,
		},
		Channels: []dex.ChannelDef{UserMessages, ToolApprovals},
		Streams:  []dex.StreamDef{AnswerText},
	}
}

// SendUserMessage queues a message; it is answered after every earlier message, in order.
func (*TravelAssistantFlow) SendUserMessage(ctx dex.Context, message UserMessage) (*dex.RPCResult[bool], error) {
	message.Text = strings.TrimSpace(message.Text)
	if message.Text == "" {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	if err := UserMessages.Publish(ctx, message); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// DecideToolCall approves or rejects the pending call with this ID; false when it is not waiting.
func (*TravelAssistantFlow) DecideToolCall(ctx dex.Context, decision ToolCallDecision) (*dex.RPCResult[bool], error) {
	pending, isPending, err := getOptionalAttribute(ctx, PendingApprovalAttribute)
	if err != nil {
		return nil, err
	}
	if !isPending || pending.CallID != decision.CallID {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	if err := PendingApprovalAttribute.Delete(ctx); err != nil {
		return nil, err
	}
	if err := ToolApprovals.Publish(ctx, decision.CallID, decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// StopCurrentTurn records a stop request for the running turn, cancels its effect-free Steps,
// and schedules the Step that resolves the turn. A running card tool is never canceled.
func (*TravelAssistantFlow) StopCurrentTurn(ctx dex.Context, _ dex.None) (*dex.RPCResult[bool], error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	turn := state.CurrentTurn
	if turn == nil || turn.Status != TurnRunning || turn.StopRequested {
		return &dex.RPCResult[bool]{Output: false}, nil
	}
	turn.StopRequested = true
	if err := ConversationStateAttribute.Set(ctx, state); err != nil {
		return nil, err
	}
	result := &dex.RPCResult[bool]{
		Output:    true,
		NextSteps: []dex.StepMovement{dex.MovementOf(ResolveStoppedTurn{}, turn.TurnID)},
	}
	return result.CancelSteps(CompactConversationHistory{}, CallTravelModel{}, AwaitToolApproval{}), nil
}

// SetModelChoice switches between the fast and the careful model from the next answer on.
func (*TravelAssistantFlow) SetModelChoice(ctx dex.Context, choice string) (*dex.RPCResult[bool], error) {
	if choice != ModelChoiceFast && choice != ModelChoiceCareful {
		return nil, fmt.Errorf("model choice must be %q or %q", ModelChoiceFast, ModelChoiceCareful)
	}
	if err := ModelChoiceAttribute.Set(ctx, choice); err != nil {
		return nil, err
	}
	return &dex.RPCResult[bool]{Output: true}, nil
}

// GetHistoryPage returns one chunk of saved messages; the caller loads the archived chunk by its token.
func (*TravelAssistantFlow) GetHistoryPage(ctx dex.Context, request HistoryPageRequest) (*dex.RPCResult[HistoryPage], error) {
	pageToken, err := ValidateHistoryPageToken(request.PageToken)
	if err != nil {
		return nil, err
	}
	chunk, err := getMessageChunk(ctx, pageToken)
	if err != nil {
		return nil, err
	}
	page := HistoryPage{PageToken: pageToken, Messages: newestFirst(chunk.Messages)}
	if pageToken == CurrentChunkKey {
		state, err := getConversationState(ctx)
		if err != nil {
			return nil, err
		}
		page.NextPageToken = state.LatestArchivedChunkToken
	} else {
		firstSequence, err := strconv.ParseUint(pageToken, 10, 64)
		if err != nil {
			return nil, err
		}
		if firstSequence > MessageChunkSize {
			page.NextPageToken = ArchiveChunkToken(firstSequence - MessageChunkSize)
		}
	}
	return &dex.RPCResult[HistoryPage]{Output: page}, nil
}

// GetConversationSnapshot returns everything the screen shows after a reload.
func (*TravelAssistantFlow) GetConversationSnapshot(ctx dex.Context, _ dex.None) (*dex.RPCResult[ConversationSnapshot], error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	chunk, err := getMessageChunk(ctx, CurrentChunkKey)
	if err != nil {
		return nil, err
	}
	modelChoice, err := getModelChoice(ctx)
	if err != nil {
		return nil, err
	}
	pendingApproval, isPending, err := getOptionalAttribute(ctx, PendingApprovalAttribute)
	if err != nil {
		return nil, err
	}
	queued, err := UserMessages.PendingMessages(ctx)
	if err != nil {
		return nil, err
	}
	snapshot := ConversationSnapshot{
		ModelChoice:       modelChoice,
		CurrentTurn:       state.CurrentTurn,
		RecentMessages:    chunk.Messages,
		OlderPageToken:    state.LatestArchivedChunkToken,
		QueuedMessages:    make([]string, 0, len(queued)),
		PendingToolCalls:  state.PendingToolCalls,
		SummarizedThrough: state.SummarizedThroughSequence,
	}
	if isPending {
		snapshot.PendingApproval = &pendingApproval
	}
	for _, message := range queued {
		snapshot.QueuedMessages = append(snapshot.QueuedMessages, message.Value.Text)
	}
	return &dex.RPCResult[ConversationSnapshot]{Output: snapshot}, nil
}

// GetDexSummary shows no fields; the screen reads GetConversationSnapshot.
func (*TravelAssistantFlow) GetDexSummary(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// GetDexDisplay shows no fields; the screen reads GetConversationSnapshot.
func (*TravelAssistantFlow) GetDexDisplay(dex.Context, dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Wait for the employee's next queued message and start a turn that answers it."
type AwaitUserMessage struct {
	dex.StepDefaults
}

func (AwaitUserMessage) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (AwaitUserMessage) WaitFor(dex.Context, dex.None) (*dex.Wait, error) {
	return dex.Until(UserMessages.ForOne()), nil
}

func (AwaitUserMessage) Execute(ctx dex.Context, _ dex.None) (*dex.StepDecision, error) {
	messages, err := UserMessages.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if len(messages) != 1 {
		return nil, fmt.Errorf("expected one user message, got %d", len(messages))
	}
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	modelChoice, err := getModelChoice(ctx)
	if err != nil {
		return nil, err
	}
	turnID := fmt.Sprintf("turn-%d", state.NextSequence)
	// The model choice is copied once per turn, so a switch applies from the next answer.
	state.CurrentTurn = &TravelTurn{TurnID: turnID, ModelChoice: modelChoice, Status: TurnRunning}
	state.PendingToolCalls = nil
	if err := appendMessages(ctx, &state, ConversationMessage{TurnID: turnID, Role: RoleUser, Text: messages[0].Text}); err != nil {
		return nil, err
	}
	if token := nextUnsummarizedChunkToken(state); token != "" {
		return dex.GoTo(CompactConversationHistory{}, CompactionRequest{TurnID: turnID, ChunkToken: token},
			dex.WithStepOptions(compactionStepOptions(token))), nil
	}
	return dex.GoTo(CallTravelModel{}, turnID), nil
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Summarize one archived message chunk without holding a lock, so Stop is never blocked."
type CompactConversationHistory struct {
	dex.StepDefaultsNoWaitFor[CompactionRequest]
	flow *TravelAssistantFlow
}

func (CompactConversationHistory) GetStepOptions() *dex.StepOptions {
	return compactionStepOptions(CurrentChunkKey)
}

func (step CompactConversationHistory) Execute(ctx dex.Context, request CompactionRequest) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, request.TurnID) || state.CurrentTurn.StopRequested {
		return dex.DeadEnd(), nil
	}
	chunk, err := getMessageChunk(ctx, request.ChunkToken)
	if err != nil {
		return nil, err
	}
	summary, err := step.flow.model.SummarizeConversation(ctx, state.Summary, chunk.Messages)
	if err != nil {
		return nil, err
	}
	request.Summary = &summary
	request.SummarizedThroughSequence = chunk.Messages[len(chunk.Messages)-1].Sequence
	return dex.GoTo(CommitConversationSummary{}, request), nil
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Store a new summary for its explicit range, or continue without one when summarizing failed."
type CommitConversationSummary struct {
	dex.StepDefaultsNoWaitFor[CompactionRequest]
}

func (CommitConversationSummary) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (CommitConversationSummary) Execute(ctx dex.Context, request CompactionRequest) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, request.TurnID) || state.CurrentTurn.StopRequested {
		return dex.DeadEnd(), nil
	}
	if request.Summary == nil {
		// Summarizing failed after its retries: answer from the older summary; the next turn tries again.
		return dex.GoTo(CallTravelModel{}, request.TurnID), nil
	}
	if request.ChunkToken == nextUnsummarizedChunkToken(state) {
		// The summary covers an explicit range; the archived chunk stays for paged history.
		state.Summary = *request.Summary
		state.SummarizedThroughSequence = request.SummarizedThroughSequence
		if err := ConversationStateAttribute.Set(ctx, state); err != nil {
			return nil, err
		}
	}
	if token := nextUnsummarizedChunkToken(state); token != "" {
		return dex.GoTo(CompactConversationHistory{}, CompactionRequest{TurnID: request.TurnID, ChunkToken: token},
			dex.WithStepOptions(compactionStepOptions(token))), nil
	}
	return dex.GoTo(CallTravelModel{}, request.TurnID), nil
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Call the employee's chosen model with the summary and recent messages, streaming its answer."
type CallTravelModel struct {
	dex.StepDefaultsNoWaitFor[string]
	flow *TravelAssistantFlow
}

// The model call has no external effect, so Stop may cancel it and Dex may retry it.
func (CallTravelModel) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout:             5 * time.Minute,
		HeartbeatTimeout:                 2 * time.Minute,
		ExecuteRetry:                     &dex.RetryPolicy{MaximumAttempts: 3, MaximumInterval: 5 * time.Second},
		ExecuteFailure:                   dex.ProceedToOnExecuteFailure(RecordModelFailure{}, nil),
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (step CallTravelModel) Execute(ctx dex.Context, turnID string) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, turnID) || state.CurrentTurn.StopRequested {
		return dex.DeadEnd(), nil
	}
	chunk, err := getMessageChunk(ctx, CurrentChunkKey)
	if err != nil {
		return nil, err
	}
	// Dex owns the context: a summary plus the messages after its range, rebuilt for every call.
	request := TravelModelRequest{ModelChoice: state.CurrentTurn.ModelChoice, Summary: state.Summary}
	for _, message := range chunk.Messages {
		if message.Sequence > state.SummarizedThroughSequence {
			request.RecentMessages = append(request.RecentMessages, message)
		}
	}
	answerText, err := dex.NewBufferedTextStream(ctx, AnswerText)
	if err != nil {
		return nil, err
	}
	reply, err := step.flow.model.AnswerTravelRequest(ctx, request, answerText.Write)
	if err != nil {
		return nil, err
	}
	return dex.GoTo(CommitModelReply{}, ModelReply{TurnID: turnID, Text: reply.Text, ToolCalls: reply.ToolCalls}), nil
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Record that the model could not answer after its retries and end the turn."
type RecordModelFailure struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (RecordModelFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (RecordModelFailure) Execute(ctx dex.Context, turnID string) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, turnID) {
		return dex.DeadEnd(), nil
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	state.CurrentTurn.Status = TurnFailed
	failure := ConversationMessage{TurnID: turnID, Role: RoleAssistant, Text: "Sorry, the assistant could not answer. Please try again."}
	if err := appendMessages(ctx, &state, failure); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitUserMessage{}, nil), nil
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Commit the model's answer and its tool calls with stable IDs, or end the turn."
type CommitModelReply struct {
	dex.StepDefaultsNoWaitFor[ModelReply]
}

func (CommitModelReply) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (CommitModelReply) Execute(ctx dex.Context, reply ModelReply) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, reply.TurnID) {
		return dex.DeadEnd(), nil
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	assistant := ConversationMessage{TurnID: reply.TurnID, Role: RoleAssistant, Text: reply.Text}
	for index, requested := range reply.ToolCalls {
		call := ToolCall{
			CallID:    fmt.Sprintf("call-%d-%d", state.NextSequence, index+1),
			TurnID:    reply.TurnID,
			ToolName:  requested.ToolName,
			Arguments: requested.Arguments,
		}
		assistant.ToolCalls = append(assistant.ToolCalls, call)
		state.PendingToolCalls = append(state.PendingToolCalls, PendingToolCall{Call: call, Progress: CallPlanned})
	}
	if len(assistant.ToolCalls) == 0 {
		state.CurrentTurn.Status = TurnCompleted
	}
	if err := appendMessages(ctx, &state, assistant); err != nil {
		return nil, err
	}
	if len(assistant.ToolCalls) == 0 {
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	return dex.GoTo(RouteNextToolCall{}, reply.TurnID), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Run the next read-only call, ask approval for a card call, or call the model again."
type RouteNextToolCall struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (RouteNextToolCall) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (RouteNextToolCall) Execute(ctx dex.Context, turnID string) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, turnID) {
		return dex.DeadEnd(), nil
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	if len(state.PendingToolCalls) == 0 {
		if token := nextUnsummarizedChunkToken(state); token != "" {
			return dex.GoTo(CompactConversationHistory{}, CompactionRequest{TurnID: turnID, ChunkToken: token},
				dex.WithStepOptions(compactionStepOptions(token))), nil
		}
		return dex.GoTo(CallTravelModel{}, turnID), nil
	}
	next := &state.PendingToolCalls[0]
	call := next.Call
	if IsReadOnlyTool(call.ToolName) {
		next.Progress = CallRunning
		if err := ConversationStateAttribute.Set(ctx, state); err != nil {
			return nil, err
		}
		return dex.GoTo(RunReadOnlyTool{}, call), nil
	}
	if IsCardTool(call.ToolName) {
		next.Progress = CallAwaitingApproval
		if err := ConversationStateAttribute.Set(ctx, state); err != nil {
			return nil, err
		}
		// Stored so a reloaded screen shows the approval that is waiting.
		if err := PendingApprovalAttribute.Set(ctx, call); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitToolApproval{}, call), nil
	}
	if err := recordToolResult(ctx, &state, ToolResult{
		Call: call, Outcome: OutcomeFailed, Content: fmt.Sprintf("There is no tool named %q.", call.ToolName),
	}); err != nil {
		return nil, err
	}
	return dex.GoTo(RouteNextToolCall{}, turnID), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Search flights or read the travel policy; both only read, so they may retry."
type RunReadOnlyTool struct {
	dex.StepDefaultsNoWaitFor[ToolCall]
	flow *TravelAssistantFlow
}

func (RunReadOnlyTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Minute,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 3, MaximumInterval: 5 * time.Second},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordToolFailure{}, nil),
	}
}

func (step RunReadOnlyTool) Execute(ctx dex.Context, call ToolCall) (*dex.StepDecision, error) {
	var content string
	var err error
	switch call.ToolName {
	case ToolSearchFlights:
		content, err = step.flow.services.SearchFlights(ctx, call.Arguments)
	case ToolReadTravelPolicy:
		content, err = step.flow.services.ReadTravelPolicy(ctx, call.Arguments)
	default:
		err = fmt.Errorf("%s is not a read-only tool", call.ToolName)
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(RecordToolResult{}, ToolResult{Call: call, Outcome: OutcomeDone, Content: content}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Wait for the employee to approve or reject this exact booking or cancellation."
type AwaitToolApproval struct {
	dex.StepDefaults
}

func (AwaitToolApproval) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (AwaitToolApproval) WaitFor(_ dex.Context, call ToolCall) (*dex.Wait, error) {
	return dex.Until(ToolApprovals.ForOne(call.CallID)), nil
}

func (AwaitToolApproval) Execute(ctx dex.Context, call ToolCall) (*dex.StepDecision, error) {
	decisions, err := ToolApprovals.GetConditionResults(ctx, call.CallID)
	if err != nil {
		return nil, err
	}
	if len(decisions) != 1 {
		return nil, fmt.Errorf("expected one decision for call %s, got %d", call.CallID, len(decisions))
	}
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, call.TurnID) {
		return dex.DeadEnd(), nil
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	if err := PendingApprovalAttribute.Delete(ctx); err != nil {
		return nil, err
	}
	if !decisions[0].IsApproved {
		if err := recordToolResult(ctx, &state, ToolResult{
			Call: call, Outcome: OutcomeDeclined, Content: "The employee rejected this request.",
		}); err != nil {
			return nil, err
		}
		return dex.GoTo(RouteNextToolCall{}, call.TurnID), nil
	}
	state.PendingToolCalls[0].Progress = CallRunning
	if err := ConversationStateAttribute.Set(ctx, state); err != nil {
		return nil, err
	}
	return dex.GoTo(RunCardTool{}, call), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Book a flight or cancel a booking once, with a reference from the Flow ID and call ID."
type RunCardTool struct {
	dex.StepDefaultsNoWaitFor[ToolCall]
	flow *TravelAssistantFlow
}

// One attempt: the card is charged at most once, and Stop never cancels this Step.
func (RunCardTool) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 2 * time.Minute,
		ExecuteDurability:    dex.StepDurabilitySync,
		ExecuteRetry:         &dex.RetryPolicy{MaximumAttempts: 1},
		ExecuteFailure:       dex.ProceedToOnExecuteFailure(RecordToolFailure{}, nil),
	}
}

func (step RunCardTool) Execute(ctx dex.Context, call ToolCall) (*dex.StepDecision, error) {
	// Read without a lock: a Stop committed before the call cancels it; a later Stop lets it finish.
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if isTurnRunning(state, call.TurnID) && state.CurrentTurn.StopRequested {
		return dex.GoTo(RecordToolResult{}, ToolResult{
			Call: call, Outcome: OutcomeCanceled, Content: "Stopped before the request was sent.",
		}), nil
	}
	reference := CardReference(ctx.FlowID(), call.CallID)
	var content string
	switch call.ToolName {
	case ToolBookFlight:
		content, err = step.flow.services.BookFlight(ctx, call.Arguments, reference)
	case ToolCancelBooking:
		content, err = step.flow.services.CancelBooking(ctx, call.Arguments, reference)
	default:
		err = fmt.Errorf("%s is not a card tool", call.ToolName)
	}
	if err != nil {
		return nil, err
	}
	return dex.GoTo(RecordToolResult{}, ToolResult{Call: call, Outcome: OutcomeDone, Content: content}), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Commit a finished tool result, then continue the turn or finish a requested stop."
type RecordToolResult struct {
	dex.StepDefaultsNoWaitFor[ToolResult]
}

func (RecordToolResult) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (RecordToolResult) Execute(ctx dex.Context, result ToolResult) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, result.Call.TurnID) {
		return dex.DeadEnd(), nil
	}
	if err := recordToolResult(ctx, &state, result); err != nil {
		return nil, err
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	return dex.GoTo(RouteNextToolCall{}, result.Call.TurnID), nil
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Record a tool call that failed after its retries; a card call without proof is outcome unknown."
type RecordToolFailure struct {
	dex.StepDefaultsNoWaitFor[ToolCall]
}

func (RecordToolFailure) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (RecordToolFailure) Execute(ctx dex.Context, call ToolCall) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, call.TurnID) {
		return dex.DeadEnd(), nil
	}
	detail := "no failure detail"
	if failure := ctx.RecoveryError(); failure != nil {
		detail = failure.Detail
	}
	result := ToolResult{Call: call, Outcome: OutcomeFailed, Content: fmt.Sprintf("%s failed: %s", call.ToolName, detail)}
	if IsCardTool(call.ToolName) {
		// Never retried with a new reference: the vendor may have booked before timing out.
		result = ToolResult{Call: call, Outcome: OutcomeOutcomeUnknown, Content: fmt.Sprintf(
			"%s reported no result (%s). It may have taken effect under reference %s; check before trying again.",
			call.ToolName, detail, CardReference(ctx.FlowID(), call.CallID))}
	}
	if err := recordToolResult(ctx, &state, result); err != nil {
		return nil, err
	}
	if state.CurrentTurn.StopRequested {
		if err := finishStoppedTurn(ctx, &state); err != nil {
			return nil, err
		}
		return dex.GoTo(AwaitUserMessage{}, nil), nil
	}
	return dex.GoTo(RouteNextToolCall{}, call.TurnID), nil
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Resolve a stopped turn: keep committed results, cancel calls that never started."
type ResolveStoppedTurn struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (ResolveStoppedTurn) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            turnStateLocks,
		ExecuteLoadAttributeMapInstances: currentChunkLoad,
	}
}

func (ResolveStoppedTurn) Execute(ctx dex.Context, turnID string) (*dex.StepDecision, error) {
	state, err := getConversationState(ctx)
	if err != nil {
		return nil, err
	}
	if !isTurnRunning(state, turnID) {
		return dex.DeadEnd(), nil
	}
	// A started card call finishes; its RecordToolResult then resolves the turn.
	for _, pending := range state.PendingToolCalls {
		if pending.Progress == CallRunning {
			return dex.DeadEnd(), nil
		}
	}
	if err := finishStoppedTurn(ctx, &state); err != nil {
		return nil, err
	}
	return dex.GoTo(AwaitUserMessage{}, nil), nil
}

// finishStoppedTurn writes a canceled result for every call that never started, clears the
// pending approval, and marks the turn stopped. Callers hold turnStateLocks.
func finishStoppedTurn(ctx dex.Context, state *ConversationState) error {
	for _, pending := range state.PendingToolCalls {
		canceled := ConversationMessage{
			TurnID: pending.Call.TurnID, Role: RoleTool, ToolCallID: pending.Call.CallID, ToolName: pending.Call.ToolName,
			Outcome: OutcomeCanceled, Text: "Stopped by the employee before it ran.",
		}
		if err := appendMessages(ctx, state, canceled); err != nil {
			return err
		}
	}
	state.PendingToolCalls = nil
	state.CurrentTurn.Status = TurnStopped
	if err := PendingApprovalAttribute.Delete(ctx); err != nil {
		return err
	}
	return ConversationStateAttribute.Set(ctx, *state)
}

// recordToolResult appends the result message and removes the call from the pending list.
func recordToolResult(ctx dex.Context, state *ConversationState, result ToolResult) error {
	remaining := state.PendingToolCalls[:0]
	for _, pending := range state.PendingToolCalls {
		if pending.Call.CallID != result.Call.CallID {
			remaining = append(remaining, pending)
		}
	}
	state.PendingToolCalls = remaining
	return appendMessages(ctx, state, ConversationMessage{
		TurnID: result.Call.TurnID, Role: RoleTool, ToolCallID: result.Call.CallID, ToolName: result.Call.ToolName,
		Outcome: result.Outcome, Text: result.Content,
	})
}

// appendMessages assigns sequences, archives a full current chunk, and saves the state.
// Only the current chunk is loaded; callers lock it and the state.
func appendMessages(ctx dex.Context, state *ConversationState, messages ...ConversationMessage) error {
	chunk, err := getMessageChunk(ctx, CurrentChunkKey)
	if err != nil {
		return err
	}
	for _, message := range messages {
		if len(chunk.Messages) == MessageChunkSize {
			archiveToken := ArchiveChunkToken(state.CurrentChunkFirstSequence)
			if err := ConversationMessages.Set(ctx, archiveToken, chunk); err != nil {
				return err
			}
			state.LatestArchivedChunkToken = archiveToken
			state.CurrentChunkFirstSequence = state.NextSequence
			chunk = MessageChunk{}
		}
		message.Sequence = state.NextSequence
		state.NextSequence++
		chunk.Messages = append(chunk.Messages, message)
	}
	if err := ConversationMessages.Set(ctx, CurrentChunkKey, chunk); err != nil {
		return err
	}
	return ConversationStateAttribute.Set(ctx, *state)
}

// nextUnsummarizedChunkToken returns the oldest archived chunk the summary does not cover yet.
func nextUnsummarizedChunkToken(state ConversationState) string {
	firstUnsummarized := state.SummarizedThroughSequence + 1
	if firstUnsummarized >= state.CurrentChunkFirstSequence {
		return ""
	}
	return ArchiveChunkToken(firstUnsummarized)
}

// compactionStepOptions loads exactly the archived chunk that the compaction reads; no lock, so Stop never waits for it.
func compactionStepOptions(chunkToken string) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteRetry:                     &dex.RetryPolicy{MaximumAttempts: 3, MaximumInterval: 5 * time.Second},
		ExecuteFailure:                   dex.ProceedToOnExecuteFailure(CommitConversationSummary{}, nil),
		ExecuteLoadAttributeMapInstances: []dex.AttributeMapLoad{ConversationMessages.Load(chunkToken)},
	}
}

// CardReference is the caller-chosen booking reference: unique across conversations and the same on every retry.
func CardReference(flowID, callID string) string {
	return flowID + "/" + callID
}

func isTurnRunning(state ConversationState, turnID string) bool {
	return state.CurrentTurn != nil && state.CurrentTurn.TurnID == turnID && state.CurrentTurn.Status == TurnRunning
}

// ArchiveChunkToken is the key of the archived chunk whose first message has this sequence.
func ArchiveChunkToken(firstSequence uint64) string {
	return fmt.Sprintf("%020d", firstSequence)
}

// ValidateHistoryPageToken accepts "", "current", or an archived chunk token.
func ValidateHistoryPageToken(pageToken string) (string, error) {
	if pageToken == "" || pageToken == CurrentChunkKey {
		return CurrentChunkKey, nil
	}
	firstSequence, err := strconv.ParseUint(pageToken, 10, 64)
	if err != nil || len(pageToken) != 20 || firstSequence == 0 || (firstSequence-1)%MessageChunkSize != 0 {
		return "", fmt.Errorf("invalid page token %q", pageToken)
	}
	return pageToken, nil
}

func getConversationState(ctx dex.Context) (ConversationState, error) {
	state, isSet, err := getOptionalAttribute(ctx, ConversationStateAttribute)
	if err != nil || isSet {
		return state, err
	}
	return ConversationState{NextSequence: 1, CurrentChunkFirstSequence: 1}, nil
}

func getModelChoice(ctx dex.Context) (string, error) {
	choice, isSet, err := getOptionalAttribute(ctx, ModelChoiceAttribute)
	if err != nil || isSet {
		return choice, err
	}
	return ModelChoiceFast, nil
}

func getMessageChunk(ctx dex.Context, key string) (MessageChunk, error) {
	chunk, err := ConversationMessages.Get(ctx, key)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) && key == CurrentChunkKey {
		return MessageChunk{}, nil
	}
	return chunk, err
}

func getOptionalAttribute[T any](ctx dex.Context, attribute dex.Attribute[T]) (T, bool, error) {
	value, err := attribute.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return value, false, nil
	}
	return value, err == nil, err
}

func newestFirst(messages []ConversationMessage) []ConversationMessage {
	result := make([]ConversationMessage, len(messages))
	for index := range messages {
		result[len(messages)-1-index] = messages[index]
	}
	return result
}

var _ dex.Flow = (*TravelAssistantFlow)(nil)
