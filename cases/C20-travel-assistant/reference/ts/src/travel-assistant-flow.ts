/** TravelAssistantFlow: one employee's travel conversation, open for years. */

import {
  Attribute,
  AttributeMap,
  Channel,
  ChannelMap,
  ExecuteFailure,
  StepList,
  StepMovement,
  Stream,
  Wait,
  deadEnd,
  goTo,
  goToMany,
  jsonCodec,
  rpc,
  stringCodec,
  type AttributeLock,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import {
  MODEL_CHOICE_CAREFUL,
  MODEL_CHOICE_FAST,
  TOOL_BOOK_FLIGHT,
  TOOL_CANCEL_BOOKING,
  TOOL_READ_TRAVEL_POLICY,
  TOOL_SEARCH_FLIGHTS,
  isCardTool,
  isReadOnlyTool,
  type RequestedToolCall,
  type TravelLanguageModel,
  type TravelModelReply,
  type TravelServices,
} from "./travel-services.js";

export const CURRENT_CHUNK_KEY = "current";
export const MESSAGE_CHUNK_SIZE = 100;

export interface ToolCall {
  readonly callId: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, string>>;
}

export interface ConversationMessage {
  readonly sequence: number;
  readonly turnId: string;
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly toolCalls?: readonly ToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly outcome?: "done" | "failed" | "declined" | "canceled" | "outcome_unknown";
}

export interface PendingToolCall {
  readonly call: ToolCall;
  readonly progress: "planned" | "awaiting_approval" | "running";
}

export interface TravelTurn {
  readonly turnId: string;
  readonly modelChoice: string;
  readonly status: "running" | "completed" | "stopped" | "failed";
  readonly stopRequested: boolean;
}

/** The small state record that indexes the chunked message map. */
export interface ConversationState {
  readonly nextSequence: number;
  readonly currentChunkFirstSequence: number;
  readonly latestArchivedChunkToken?: string;
  readonly summarizedThroughSequence: number;
  readonly summary: string;
  readonly currentTurn?: TravelTurn;
  readonly pendingToolCalls: readonly PendingToolCall[];
}

export interface MessageChunk {
  readonly messages: readonly ConversationMessage[];
}

export interface UserMessage {
  readonly text: string;
}

export interface ToolCallDecision {
  readonly callId: string;
  readonly isApproved: boolean;
}

export interface ModelReply {
  readonly turnId: string;
  readonly text: string;
  readonly toolCalls: readonly RequestedToolCall[];
}

export interface ToolResult {
  readonly call: ToolCall;
  readonly outcome: NonNullable<ConversationMessage["outcome"]>;
  readonly content: string;
}

export interface CompactionRequest {
  readonly turnId: string;
  readonly chunkToken: string;
  // Set by the summarizing Step; absent when its failure route reaches the commit.
  readonly summary?: string;
  readonly summarizedThroughSequence?: number;
}

export interface HistoryPageRequest {
  readonly pageToken: string;
}

export interface HistoryPage {
  readonly pageToken: string;
  readonly messages: readonly ConversationMessage[];
  readonly nextPageToken: string;
}

export interface ConversationSnapshot {
  readonly modelChoice: string;
  readonly currentTurn?: TravelTurn;
  readonly recentMessages: readonly ConversationMessage[];
  readonly olderPageToken: string;
  readonly pendingApproval?: ToolCall;
  readonly queuedMessages: readonly string[];
  readonly pendingToolCalls: readonly PendingToolCall[];
  readonly summarizedThroughSequence: number;
}

export const conversationState = new Attribute("conversation-state", jsonCodec<ConversationState>());
export const modelChoice = new Attribute("model-choice", stringCodec);
export const pendingApproval = new Attribute("pending-approval", jsonCodec<ToolCall>());
export const conversationMessages = new AttributeMap("conversation-messages", jsonCodec<MessageChunk>());

export const userMessages = new Channel("user-messages", jsonCodec<UserMessage>());
// Keyed by tool-call ID, so an approval releases only its own call.
export const toolApprovals = new ChannelMap("tool-approvals", jsonCodec<ToolCallDecision>());

export const answerText = new Stream("answer-text", stringCodec, 1 << 20);

// Shared by the Stop RPC and every Step that writes turn state.
const TURN_STATE_LOCKS: readonly AttributeLock[] = [
  conversationState.lock(),
  pendingApproval.lock(),
  conversationMessages.lock(CURRENT_CHUNK_KEY),
];

const TURN_STATE_STEP_OPTIONS: StepOptions = {
  executeLockAttributes: TURN_STATE_LOCKS,
  executeLoadAttributeMapInstances: [conversationMessages.load(CURRENT_CHUNK_KEY)],
};

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Wait for the employee's next queued message and start a turn that answers it."
class AwaitUserMessage implements Step<Record<string, never>> {
  public getStepType(): string {
    return "AwaitUserMessage";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public waitFor(_context: Context, _input: Record<string, never>): Wait {
    return Wait.until(userMessages.forOne());
  }

  public execute(context: Context, _input: Record<string, never>): StepDecision {
    const [message] = userMessages.results(context);
    if (message === undefined) {
      throw new Error("expected one user message");
    }
    let state = readConversationState(context);
    const turnId = `turn-${state.nextSequence}`;
    // The model choice is copied once per turn, so a switch applies from the next answer.
    const turn: TravelTurn = { turnId, modelChoice: readModelChoice(context), status: "running", stopRequested: false };
    state = { ...state, currentTurn: turn, pendingToolCalls: [] };
    state = appendMessages(context, state, [{ turnId, role: "user", text: message.text }]);
    const chunkToken = nextUnsummarizedChunkToken(state);
    if (chunkToken !== undefined) {
      return goToMany(StepMovement.of(CompactConversationHistory, { turnId, chunkToken }, compactionStepOptions(chunkToken)));
    }
    return goTo(CallTravelModel, turnId);
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Summarize one archived message chunk without holding a lock, so Stop is never blocked."
class CompactConversationHistory implements Step<CompactionRequest> {
  public constructor(private readonly model: TravelLanguageModel) {}

  public getStepType(): string {
    return "CompactConversationHistory";
  }

  public getStepOptions(): StepOptions {
    return compactionStepOptions(CURRENT_CHUNK_KEY);
  }

  public async execute(context: Context, request: CompactionRequest): Promise<StepDecision> {
    const state = readConversationState(context);
    if (!isTurnRunning(state, request.turnId) || state.currentTurn?.stopRequested) {
      return deadEnd();
    }
    const chunk = conversationMessages.get(context, request.chunkToken) as MessageChunk;
    const summary = await this.model.summarizeConversation(state.summary, chunk.messages);
    return goTo(CommitConversationSummary, {
      ...request,
      summary,
      summarizedThroughSequence: chunk.messages[chunk.messages.length - 1]!.sequence,
    });
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Store a new summary for its explicit range, or continue without one when summarizing failed."
class CommitConversationSummary implements Step<CompactionRequest> {
  public getStepType(): string {
    return "CommitConversationSummary";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, request: CompactionRequest): StepDecision {
    let state = readConversationState(context);
    if (!isTurnRunning(state, request.turnId) || state.currentTurn!.stopRequested) {
      return deadEnd();
    }
    if (request.summary === undefined || request.summarizedThroughSequence === undefined) {
      // Summarizing failed after its retries: answer from the older summary; the next turn tries again.
      return goTo(CallTravelModel, request.turnId);
    }
    if (request.chunkToken === nextUnsummarizedChunkToken(state)) {
      // The summary covers an explicit range; the archived chunk stays for paged history.
      state = { ...state, summary: request.summary, summarizedThroughSequence: request.summarizedThroughSequence };
      conversationState.set(context, state);
    }
    const chunkToken = nextUnsummarizedChunkToken(state);
    if (chunkToken !== undefined) {
      return goToMany(
        StepMovement.of(CompactConversationHistory, { turnId: request.turnId, chunkToken }, compactionStepOptions(chunkToken)),
      );
    }
    return goTo(CallTravelModel, request.turnId);
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Call the employee's chosen model with the summary and recent messages, streaming its answer."
class CallTravelModel implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly model: TravelLanguageModel) {}

  public getStepType(): string {
    return "CallTravelModel";
  }

  // The model call has no external effect, so Stop may cancel it and Dex may retry it.
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 300_000,
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 3, maximumIntervalMs: 5_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordModelFailure),
      executeLoadAttributeMapInstances: [conversationMessages.load(CURRENT_CHUNK_KEY)],
    };
  }

  public async execute(context: Context, turnId: string): Promise<StepDecision> {
    const state = readConversationState(context);
    if (!isTurnRunning(state, turnId) || state.currentTurn?.stopRequested) {
      return deadEnd();
    }
    // Dex owns the context: a summary plus the messages after its range, rebuilt for every call.
    const recentMessages = readMessageChunk(context, CURRENT_CHUNK_KEY).messages.filter(
      (message) => message.sequence > state.summarizedThroughSequence,
    );
    const writer = answerText.bufferedText(context);
    const request = { modelChoice: state.currentTurn!.modelChoice, summary: state.summary, recentMessages };
    let reply: TravelModelReply | undefined;
    for await (const event of this.model.streamTravelAnswer(request, context.cancellationSignal)) {
      if (event.kind === "delta") {
        writer.write(event.text);
      } else {
        reply = event.reply;
      }
    }
    if (reply === undefined) {
      throw new Error("the model stream ended without a reply");
    }
    return goTo(CommitModelReply, { turnId, text: reply.text, toolCalls: reply.toolCalls });
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Record that the model could not answer after its retries and end the turn."
class RecordModelFailure implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecordModelFailure";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, turnId: string): StepDecision {
    let state = readConversationState(context);
    if (!isTurnRunning(state, turnId)) {
      return deadEnd();
    }
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    state = { ...state, currentTurn: { ...state.currentTurn!, status: "failed" } };
    appendMessages(context, state, [
      { turnId, role: "assistant", text: "Sorry, the assistant could not answer. Please try again." },
    ]);
    return goTo(AwaitUserMessage, {});
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Commit the model's answer and its tool calls with stable IDs, or end the turn."
class CommitModelReply implements Step<ModelReply> {
  public getStepType(): string {
    return "CommitModelReply";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, reply: ModelReply): StepDecision {
    let state = readConversationState(context);
    if (!isTurnRunning(state, reply.turnId)) {
      return deadEnd();
    }
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    const toolCalls: ToolCall[] = reply.toolCalls.map((requested, index) => ({
      callId: `call-${state.nextSequence}-${index + 1}`,
      turnId: reply.turnId,
      toolName: requested.toolName,
      arguments: requested.arguments,
    }));
    state = {
      ...state,
      currentTurn: toolCalls.length === 0 ? { ...state.currentTurn!, status: "completed" } : state.currentTurn,
      pendingToolCalls: [...state.pendingToolCalls, ...toolCalls.map((call) => ({ call, progress: "planned" as const }))],
    };
    appendMessages(context, state, [{ turnId: reply.turnId, role: "assistant", text: reply.text, toolCalls }]);
    if (toolCalls.length === 0) {
      return goTo(AwaitUserMessage, {});
    }
    return goTo(RouteNextToolCall, reply.turnId);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Run the next read-only call, ask approval for a card call, or call the model again."
class RouteNextToolCall implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RouteNextToolCall";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, turnId: string): StepDecision {
    const state = readConversationState(context);
    if (!isTurnRunning(state, turnId)) {
      return deadEnd();
    }
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    const [next, ...rest] = state.pendingToolCalls;
    if (next === undefined) {
      const chunkToken = nextUnsummarizedChunkToken(state);
      if (chunkToken !== undefined) {
        return goToMany(StepMovement.of(CompactConversationHistory, { turnId, chunkToken }, compactionStepOptions(chunkToken)));
      }
      return goTo(CallTravelModel, turnId);
    }
    const call = next.call;
    if (isReadOnlyTool(call.toolName)) {
      conversationState.set(context, { ...state, pendingToolCalls: [{ call, progress: "running" }, ...rest] });
      return goTo(RunReadOnlyTool, call);
    }
    if (isCardTool(call.toolName)) {
      conversationState.set(context, { ...state, pendingToolCalls: [{ call, progress: "awaiting_approval" }, ...rest] });
      // Stored so a reloaded screen shows the approval that is waiting.
      pendingApproval.set(context, call);
      return goTo(AwaitToolApproval, call);
    }
    recordToolResult(context, state, { call, outcome: "failed", content: `There is no tool named ${call.toolName}.` });
    return goTo(RouteNextToolCall, turnId);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Search flights or read the travel policy; both only read, so they may retry."
class RunReadOnlyTool implements Step<ToolCall> {
  public constructor(private readonly services: TravelServices) {}

  public getStepType(): string {
    return "RunReadOnlyTool";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 3, maximumIntervalMs: 5_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordToolFailure),
    };
  }

  public async execute(_context: Context, call: ToolCall): Promise<StepDecision> {
    let content: string;
    if (call.toolName === TOOL_SEARCH_FLIGHTS) {
      content = await this.services.searchFlights(call.arguments);
    } else if (call.toolName === TOOL_READ_TRAVEL_POLICY) {
      content = await this.services.readTravelPolicy(call.arguments);
    } else {
      throw new Error(`${call.toolName} is not a read-only tool`);
    }
    return goTo(RecordToolResult, { call, outcome: "done", content });
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Wait for the employee to approve or reject this exact booking or cancellation."
class AwaitToolApproval implements Step<ToolCall> {
  public getStepType(): string {
    return "AwaitToolApproval";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public waitFor(_context: Context, call: ToolCall): Wait {
    return Wait.until(toolApprovals.forOne(call.callId));
  }

  public execute(context: Context, call: ToolCall): StepDecision {
    const [decision] = toolApprovals.results(context, call.callId);
    if (decision === undefined) {
      throw new Error(`expected one decision for call ${call.callId}`);
    }
    const state = readConversationState(context);
    if (!isTurnRunning(state, call.turnId)) {
      return deadEnd();
    }
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    pendingApproval.delete(context);
    // The JSON codec does not check types, so only a literal true approves.
    if (decision.isApproved !== true) {
      recordToolResult(context, state, { call, outcome: "declined", content: "The employee rejected this request." });
      return goTo(RouteNextToolCall, call.turnId);
    }
    conversationState.set(context, {
      ...state,
      pendingToolCalls: state.pendingToolCalls.map((pending) =>
        pending.call.callId === call.callId ? { call, progress: "running" as const } : pending,
      ),
    });
    return goTo(RunCardTool, call);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Book a flight or cancel a booking once, with a reference from the Flow ID and call ID."
class RunCardTool implements Step<ToolCall> {
  public constructor(private readonly services: TravelServices) {}

  public getStepType(): string {
    return "RunCardTool";
  }

  // One attempt: the card is charged at most once, and Stop never cancels this Step.
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000,
      executeDurability: "sync",
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(RecordToolFailure),
    };
  }

  public async execute(context: Context, call: ToolCall): Promise<StepDecision> {
    // Read without a lock: a Stop committed before the call cancels it; a later Stop lets it finish.
    const state = readConversationState(context);
    if (isTurnRunning(state, call.turnId) && state.currentTurn!.stopRequested) {
      return goTo(RecordToolResult, { call, outcome: "canceled", content: "Stopped before the request was sent." });
    }
    const reference = cardReference(context.flowId, call.callId);
    let content: string;
    if (call.toolName === TOOL_BOOK_FLIGHT) {
      content = await this.services.bookFlight(call.arguments, reference);
    } else if (call.toolName === TOOL_CANCEL_BOOKING) {
      content = await this.services.cancelBooking(call.arguments, reference);
    } else {
      throw new Error(`${call.toolName} is not a card tool`);
    }
    return goTo(RecordToolResult, { call, outcome: "done", content });
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Commit a finished tool result, then continue the turn or finish a requested stop."
class RecordToolResult implements Step<ToolResult> {
  public getStepType(): string {
    return "RecordToolResult";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, result: ToolResult): StepDecision {
    let state = readConversationState(context);
    if (!isTurnRunning(state, result.call.turnId)) {
      return deadEnd();
    }
    state = recordToolResult(context, state, result);
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    return goTo(RouteNextToolCall, result.call.turnId);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Record a tool call that failed after its retries; a card call without proof is outcome unknown."
class RecordToolFailure implements Step<ToolCall> {
  public getStepType(): string {
    return "RecordToolFailure";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, call: ToolCall): StepDecision {
    let state = readConversationState(context);
    if (!isTurnRunning(state, call.turnId)) {
      return deadEnd();
    }
    const detail = context.recoveryError?.detail ?? "no failure detail";
    // Never retried with a new reference: the vendor may have booked before timing out.
    const result: ToolResult = isCardTool(call.toolName)
      ? {
          call,
          outcome: "outcome_unknown",
          content: `${call.toolName} reported no result (${detail}). It may have taken effect under reference ${cardReference(context.flowId, call.callId)}; check before trying again.`,
        }
      : { call, outcome: "failed", content: `${call.toolName} failed: ${detail}` };
    state = recordToolResult(context, state, result);
    if (state.currentTurn!.stopRequested) {
      finishStoppedTurn(context, state);
      return goTo(AwaitUserMessage, {});
    }
    return goTo(RouteNextToolCall, call.turnId);
  }
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Resolve a stopped turn: keep committed results, cancel calls that never started."
class ResolveStoppedTurn implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "ResolveStoppedTurn";
  }

  public getStepOptions(): StepOptions {
    return TURN_STATE_STEP_OPTIONS;
  }

  public execute(context: Context, turnId: string): StepDecision {
    const state = readConversationState(context);
    if (!isTurnRunning(state, turnId)) {
      return deadEnd();
    }
    // A started card call finishes; its RecordToolResult then resolves the turn.
    if (state.pendingToolCalls.some((pending) => pending.progress === "running")) {
      return deadEnd();
    }
    finishStoppedTurn(context, state);
    return goTo(AwaitUserMessage, {});
  }
}

export class TravelAssistantFlow implements Flow<Record<string, never>> {
  private readonly awaitUserMessage = new AwaitUserMessage();
  private readonly compactConversationHistory: CompactConversationHistory;
  private readonly commitConversationSummary = new CommitConversationSummary();
  private readonly callTravelModel: CallTravelModel;
  private readonly recordModelFailure = new RecordModelFailure();
  private readonly commitModelReply = new CommitModelReply();
  private readonly routeNextToolCall = new RouteNextToolCall();
  private readonly runReadOnlyTool: RunReadOnlyTool;
  private readonly awaitToolApproval = new AwaitToolApproval();
  private readonly runCardTool: RunCardTool;
  private readonly recordToolResult = new RecordToolResult();
  private readonly recordToolFailure = new RecordToolFailure();
  private readonly resolveStoppedTurn = new ResolveStoppedTurn();

  public constructor(model: TravelLanguageModel, services: TravelServices) {
    this.compactConversationHistory = new CompactConversationHistory(model);
    this.callTravelModel = new CallTravelModel(model);
    this.runReadOnlyTool = new RunReadOnlyTool(services);
    this.runCardTool = new RunCardTool(services);
  }

  public getFlowType(): string {
    return "TravelAssistantFlow";
  }

  public getSteps(): StepList<Record<string, never>> {
    return StepList.startStep(this.awaitUserMessage).otherSteps(
      this.compactConversationHistory,
      this.commitConversationSummary,
      this.callTravelModel,
      this.recordModelFailure,
      this.commitModelReply,
      this.routeNextToolCall,
      this.runReadOnlyTool,
      this.awaitToolApproval,
      this.runCardTool,
      this.recordToolResult,
      this.recordToolFailure,
      this.resolveStoppedTurn,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [conversationState, modelChoice, pendingApproval, conversationMessages],
      channels: [userMessages, toolApprovals],
      streams: [answerText],
    };
  }

  /** Queues a message; it is answered after every earlier message, in order. */
  @rpc()
  public sendUserMessage(context: Context, message: UserMessage): RPCResult<boolean> {
    const text = (message.text ?? "").trim();
    if (text === "") {
      return { output: false };
    }
    userMessages.publish(context, { text });
    return { output: true };
  }

  /** Approves or rejects the pending call with this ID; false when it is not waiting. */
  @rpc({ lockAttributes: [pendingApproval.lock()] })
  public decideToolCall(context: Context, decision: ToolCallDecision): RPCResult<boolean> {
    const pending = pendingApproval.get(context) as ToolCall | undefined;
    if (pending === undefined || pending.callId !== decision.callId) {
      return { output: false };
    }
    pendingApproval.delete(context);
    toolApprovals.publish(context, decision.callId, decision);
    return { output: true };
  }

  /**
   * Records a stop request for the running turn, cancels its effect-free Steps, and schedules
   * the Step that resolves the turn. A running card tool is never canceled.
   */
  @rpc({ lockAttributes: [conversationState.lock()] })
  public stopCurrentTurn(context: Context): RPCResult<boolean> {
    const state = readConversationState(context);
    const turn = state.currentTurn;
    if (turn === undefined || turn.status !== "running" || turn.stopRequested) {
      return { output: false };
    }
    conversationState.set(context, { ...state, currentTurn: { ...turn, stopRequested: true } });
    return {
      output: true,
      cancelingSteps: [CompactConversationHistory, CallTravelModel, AwaitToolApproval],
      nextSteps: [StepMovement.of(ResolveStoppedTurn, turn.turnId)],
    };
  }

  /** Switches between the fast and the careful model from the next answer on. */
  @rpc({ inputCodec: stringCodec })
  public setModelChoice(context: Context, choice: string): RPCResult<boolean> {
    if (choice !== MODEL_CHOICE_FAST && choice !== MODEL_CHOICE_CAREFUL) {
      throw new Error(`model choice must be ${MODEL_CHOICE_FAST} or ${MODEL_CHOICE_CAREFUL}`);
    }
    modelChoice.set(context, choice);
    return { output: true };
  }

  /** Returns one chunk of saved messages; the caller loads only the chunk its token names. */
  @rpc()
  public getHistoryPage(context: Context, request: HistoryPageRequest): RPCResult<HistoryPage> {
    const pageToken = validateHistoryPageToken(request.pageToken);
    const chunk = readMessageChunk(context, pageToken);
    let nextPageToken = "";
    if (pageToken === CURRENT_CHUNK_KEY) {
      nextPageToken = readConversationState(context).latestArchivedChunkToken ?? "";
    } else if (Number(pageToken) > MESSAGE_CHUNK_SIZE) {
      nextPageToken = archiveChunkToken(Number(pageToken) - MESSAGE_CHUNK_SIZE);
    }
    return { output: { pageToken, messages: [...chunk.messages].reverse(), nextPageToken } };
  }

  /** Returns everything the screen shows after a reload. */
  @rpc({
    loadAttributeMapInstances: [conversationMessages.load(CURRENT_CHUNK_KEY)],
    loadChannels: [userMessages],
  })
  public getConversationSnapshot(context: Context): RPCResult<ConversationSnapshot> {
    const state = readConversationState(context);
    return {
      output: {
        modelChoice: readModelChoice(context),
        currentTurn: state.currentTurn,
        recentMessages: readMessageChunk(context, CURRENT_CHUNK_KEY).messages,
        olderPageToken: state.latestArchivedChunkToken ?? "",
        pendingApproval: pendingApproval.get(context) as ToolCall | undefined,
        queuedMessages: userMessages.pendingMessages(context).map((message) => message.value.text),
        pendingToolCalls: state.pendingToolCalls,
        summarizedThroughSequence: state.summarizedThroughSequence,
      },
    };
  }
}

/** Writes a canceled result for every call that never started, clears the approval, marks the turn stopped. */
function finishStoppedTurn(context: Context, state: ConversationState): void {
  const canceled = state.pendingToolCalls.map((pending) => ({
    turnId: pending.call.turnId,
    role: "tool" as const,
    toolCallId: pending.call.callId,
    toolName: pending.call.toolName,
    outcome: "canceled" as const,
    text: "Stopped by the employee before it ran.",
  }));
  pendingApproval.delete(context);
  appendMessages(context, { ...state, pendingToolCalls: [], currentTurn: { ...state.currentTurn!, status: "stopped" } }, canceled);
}

/** Appends the result message and removes the call from the pending list. */
function recordToolResult(context: Context, state: ConversationState, result: ToolResult): ConversationState {
  const remaining = state.pendingToolCalls.filter((pending) => pending.call.callId !== result.call.callId);
  return appendMessages(context, { ...state, pendingToolCalls: remaining }, [
    {
      turnId: result.call.turnId,
      role: "tool",
      toolCallId: result.call.callId,
      toolName: result.call.toolName,
      outcome: result.outcome,
      text: result.content,
    },
  ]);
}

/** Assigns sequences, archives a full current chunk, and saves the state; loads only the current chunk. */
function appendMessages(
  context: Context,
  state: ConversationState,
  messages: readonly Omit<ConversationMessage, "sequence">[],
): ConversationState {
  let next = state;
  let current = [...readMessageChunk(context, CURRENT_CHUNK_KEY).messages];
  for (const message of messages) {
    if (current.length === MESSAGE_CHUNK_SIZE) {
      const archiveToken = archiveChunkToken(next.currentChunkFirstSequence);
      conversationMessages.set(context, archiveToken, { messages: current });
      next = { ...next, latestArchivedChunkToken: archiveToken, currentChunkFirstSequence: next.nextSequence };
      current = [];
    }
    current.push({ ...message, sequence: next.nextSequence });
    next = { ...next, nextSequence: next.nextSequence + 1 };
  }
  conversationMessages.set(context, CURRENT_CHUNK_KEY, { messages: current });
  conversationState.set(context, next);
  return next;
}

/** The oldest archived chunk the summary does not cover yet. */
function nextUnsummarizedChunkToken(state: ConversationState): string | undefined {
  const firstUnsummarized = state.summarizedThroughSequence + 1;
  return firstUnsummarized < state.currentChunkFirstSequence ? archiveChunkToken(firstUnsummarized) : undefined;
}

/** Loads exactly the archived chunk that the compaction reads; no lock, so Stop never waits for it. */
function compactionStepOptions(chunkToken: string): StepOptions {
  return {
    executeRetry: { maximumAttempts: 3, maximumIntervalMs: 5_000 },
    executeFailure: ExecuteFailure.proceedTo(CommitConversationSummary),
    executeLoadAttributeMapInstances: [conversationMessages.load(chunkToken)],
  };
}

/** The caller-chosen booking reference: unique across conversations and the same on every retry. */
export function cardReference(flowId: string, callId: string): string {
  return `${flowId}/${callId}`;
}

function isTurnRunning(state: ConversationState, turnId: string): boolean {
  return state.currentTurn?.turnId === turnId && state.currentTurn.status === "running";
}

export function archiveChunkToken(firstSequence: number): string {
  return String(firstSequence).padStart(20, "0");
}

/** Accepts "", "current", or an archived chunk token. */
export function validateHistoryPageToken(pageToken: string): string {
  if (pageToken === "" || pageToken === CURRENT_CHUNK_KEY) {
    return CURRENT_CHUNK_KEY;
  }
  const firstSequence = Number(pageToken);
  if (!/^\d{20}$/.test(pageToken) || firstSequence === 0 || (firstSequence - 1) % MESSAGE_CHUNK_SIZE !== 0) {
    throw new Error(`invalid page token ${pageToken}`);
  }
  return pageToken;
}

function readConversationState(context: Context): ConversationState {
  return (
    (conversationState.get(context) as ConversationState | undefined) ?? {
      nextSequence: 1,
      currentChunkFirstSequence: 1,
      summarizedThroughSequence: 0,
      summary: "",
      pendingToolCalls: [],
    }
  );
}

function readModelChoice(context: Context): string {
  return (modelChoice.get(context) as string | undefined) ?? MODEL_CHOICE_FAST;
}

function readMessageChunk(context: Context, key: string): MessageChunk {
  const chunk = conversationMessages.get(context, key) as MessageChunk | undefined;
  if (chunk === undefined && key !== CURRENT_CHUNK_KEY) {
    throw new Error(`history page ${key} not found`);
  }
  return chunk ?? { messages: [] };
}
