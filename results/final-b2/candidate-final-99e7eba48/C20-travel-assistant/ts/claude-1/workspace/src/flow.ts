// TravelConversationFlow: one durable Flow per employee, alive for years.
//
// Design (see README.md for the full model):
//  * userMessages Channel = FIFO queue; AwaitUserMessage consumes one per answer ("turn").
//  * History lives in a sequentially chunked AttributeMap (100 messages per chunk, key derived from
//    the sequence number). Only exact chunk instances are loaded or locked.
//  * `session` Attribute holds the small mutable state (counters, summary, turn, pending approval).
//    Short "record" Steps write it under one lock; long Steps (model call, bookings) hold no lock so Stop
//    can always commit.
//  * Stop: a transactional RPC sets a flag and cancels only cancel-safe Steps. A started booking or
//    cancellation is never canceled; its record Step keeps the result and then resolves the turn.
import {
  Attribute,
  AttributeMap,
  Channel,
  ExecuteFailure,
  StepAttemptProgress,
  StepList,
  StepMovement,
  StepRef,
  Stream,
  Wait,
  declareRPCMethod,
  deadEnd,
  goToMany,
  jsonCodec,
  stringCodec,
  voidCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import {
  COMPACT_AT,
  EMPTY_SESSION,
  KEEP_RECENT,
  MAX_TOOL_CALLS_PER_ANSWER,
  RECENT_ID_LIMIT,
  appendKeys,
  chunkKey,
  chunkKeysForRange,
  contextKeys,
  olderChunkKey,
  type Approval,
  type ApprovalDecision,
  type ChatMessage,
  type Chunk,
  type ModelChoice,
  type Session,
  type ToolCall,
  type TurnEvent,
  type TurnState,
  type UserMessageInput,
} from "./types.js";
import type { FlightRequest, TravelServices } from "./services.js";

// ---- persistence ------------------------------------------------------------
export const sessionState = new Attribute<Session>("session", jsonCodec<Session>());
export const modelPreference = new Attribute<ModelChoice>("model-preference", jsonCodec<ModelChoice>());
export const historyChunks = new AttributeMap<Chunk>("history-chunks", jsonCodec<Chunk>());
export const userMessages = new Channel<UserMessageInput>("user-messages", jsonCodec<UserMessageInput>());
export const approvalDecisions = new Channel<ApprovalDecision>("approval-decisions", jsonCodec<ApprovalDecision>());
/** Live answer text, written through a buffered text writer. Best effort; history is the record. */
export const answerText = new Stream("answer-text", stringCodec, 1 << 20);
/** Structured turn events (JSON TurnEvent). Best effort. */
export const turnEvents = new Stream("turn-events", stringCodec, 1 << 20);

// ---- step input types ---------------------------------------------------------
interface TurnRef { readonly turnId: string }
interface ToolRun { readonly turnId: string; readonly call: ToolCall }
interface ApprovalWait { readonly turnId: string; readonly approvalId: string }
interface AssistantOutput { readonly turnId: string; readonly text: string; readonly toolCalls: readonly { name: ToolCall["name"]; args: Record<string, unknown> }[] }
interface ToolOutcome { readonly turnId: string; readonly callId: string; readonly content: string }
interface SummaryRef { readonly through: number }
interface SummaryOutput { readonly through: number; readonly summary: string }

// ---- Step option presets, also used to build per-movement load/lock options ----
const LONG = 10 * 60_000;
const BASE: Record<string, StepOptions> = {
  AwaitUserMessage: {
    executeLockAttributes: [sessionState.lock(), historyChunks.lock(chunkKey(0))],
    executeLoadAttributeMapInstances: [historyChunks.load(chunkKey(0))],
  },
  RouteTurn: { executeLockAttributes: [sessionState.lock()] },
  CallModel: {
    executeMethodTimeoutMs: LONG,
    heartbeatTimeoutMs: LONG, // a careful model may stay silent for a while
    executeRetry: { maximumAttempts: 3, totalDurationMs: 3 * LONG },
    executeDurability: "sync",
    executeFailure: ExecuteFailure.proceedTo(new StepRef("FailTurn")),
  },
  RecordAssistantMessage: { executeLockAttributes: [sessionState.lock()] },
  RunReadOnlyTool: {
    executeMethodTimeoutMs: 30_000,
    executeRetry: { maximumAttempts: 3, totalDurationMs: 120_000 },
    executeFailure: ExecuteFailure.proceedTo(new StepRef("RecordReadToolFailure")),
  },
  RecordReadToolFailure: {},
  RequestApproval: { executeLockAttributes: [sessionState.lock()] },
  AwaitApproval: { executeLockAttributes: [sessionState.lock()] },
  BookFlight: {
    executeMethodTimeoutMs: 60_000,
    executeRetry: { maximumAttempts: 3, totalDurationMs: 300_000 },
    executeDurability: "sync", // a replay must know whether the handler started
    executeFailure: ExecuteFailure.proceedTo(new StepRef("RecoverBooking")),
  },
  RecoverBooking: { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 1 }, executeDurability: "sync" },
  CancelBooking: {
    executeMethodTimeoutMs: 60_000,
    executeRetry: { maximumAttempts: 3, totalDurationMs: 300_000 },
    executeDurability: "sync",
    executeFailure: ExecuteFailure.proceedTo(new StepRef("RecoverCancellation")),
  },
  RecoverCancellation: { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 1 }, executeDurability: "sync" },
  RecordToolResult: { executeLockAttributes: [sessionState.lock()] },
  FinishTurn: { executeLockAttributes: [sessionState.lock()] },
  FailTurn: { executeLockAttributes: [sessionState.lock()] },
  ResolveStoppedTurn: { executeLockAttributes: [sessionState.lock()] },
  SummarizeHistory: { executeMethodTimeoutMs: LONG, executeRetry: { maximumAttempts: 3, totalDurationMs: 3 * LONG } },
  RecordSummary: { executeLockAttributes: [sessionState.lock()] },
};

interface Plan {
  /** Chunk instances the target Step reads. */
  readonly load?: readonly string[];
  /** Chunk instances the target Step appends to (locked and loaded). */
  readonly append?: readonly string[];
}
function toStep<I>(type: string, input: I, plan: Plan = {}): StepDecision {
  const base = BASE[type] ?? {};
  const appendKeysList = plan.append ?? [];
  const loadKeys = [...new Set([...(plan.load ?? []), ...appendKeysList])];
  const options: StepOptions = {
    ...base,
    executeLoadAttributeMapInstances: loadKeys.map((key) => historyChunks.load(key)),
    executeLockAttributes: [
      ...(base.executeLockAttributes?.length ? [sessionState.lock()] : []), // long Steps hold no lock
      ...appendKeysList.map((key) => historyChunks.lock(key)),
    ],
  };
  return goToMany(StepMovement.of<any>(new StepRef(type), input, options));
}
function movement<I>(type: string, input: I, plan: Plan = {}): StepMovement<I> {
  const decision = toStep(type, input, plan) as unknown as { movements: StepMovement<I>[] };
  return decision.movements[0]!;
}

// ---- small helpers ---------------------------------------------------------------
function currentSession(context: Context): Session {
  return sessionState.get(context) ?? EMPTY_SESSION;
}
/** The turn, only when it is the live (answering, not stopped) turn with this id. */
function liveTurn(session: Session, turnId: string): TurnState | undefined {
  const turn = session.turn;
  return turn && turn.turnId === turnId && turn.status === "answering" && !turn.stopRequested ? turn : undefined;
}
function emit(context: Context, event: TurnEvent): void {
  turnEvents.write(context, JSON.stringify(event));
}
function readMessages(context: Context, fromSeq: number, toSeqExclusive: number): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const key of chunkKeysForRange(fromSeq, toSeqExclusive)) {
    for (const message of historyChunks.get(context, key)?.messages ?? []) {
      if (message.seq >= fromSeq && message.seq < toSeqExclusive) out.push(message);
    }
  }
  return out;
}
/** Appends messages to their chunks; every touched chunk instance must be loaded and locked. */
function appendMessages(context: Context, session: Session, drafts: readonly Omit<ChatMessage, "seq">[]): Session {
  const touched = new Map<string, ChatMessage[]>();
  let seq = session.nextSeq;
  for (const draft of drafts) {
    const key = chunkKey(seq);
    if (!touched.has(key)) touched.set(key, [...(historyChunks.get(context, key)?.messages ?? [])]);
    touched.get(key)!.push({ ...draft, seq });
    seq += 1;
  }
  for (const [key, messages] of touched) historyChunks.set(context, key, { messages });
  return { ...session, nextSeq: seq };
}
/** After a turn: summarize old history, or go back to waiting for the next queued message. */
function afterTurn(session: Session): StepDecision {
  if (session.nextSeq - session.summarizedThrough >= COMPACT_AT) {
    const through = session.nextSeq - KEEP_RECENT;
    return toStep<SummaryRef>("SummarizeHistory", { through }, { load: chunkKeysForRange(session.summarizedThrough, through) });
  }
  return toStep<void>("AwaitUserMessage", undefined, { append: appendKeys(session.nextSeq) });
}
function describeCall(call: ToolCall): string {
  const a = call.args;
  return call.name === "bookFlight"
    ? `Book flight ${a.flightNumber} ${a.from}->${a.to} on ${a.date}. This charges the company card.`
    : `Cancel booking ${a.bookingId}. This credits the company card.`;
}

// ---- Steps --------------------------------------------------------------------------
// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Takes the next queued employee message in order and starts an answer."
class AwaitUserMessage implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitUserMessage"; }
  public getStepOptions(): StepOptions { return BASE.AwaitUserMessage!; }
  public waitFor(): ReturnType<typeof Wait.until> { return Wait.until(userMessages.forOne()); }
  public execute(context: Context): StepDecision {
    const [message] = userMessages.results(context);
    let session = currentSession(context);
    if (!message || session.recentMessageIds.includes(message.messageId)) {
      return toStep<void>("AwaitUserMessage", undefined, { append: appendKeys(session.nextSeq) }); // duplicate send
    }
    session = appendMessages(context, session, [{ role: "user", text: message.text, messageId: message.messageId }]);
    const turnCounter = session.turnCounter + 1;
    const model: ModelChoice = modelPreference.get(context) ?? "fast"; // switch applies from this answer on
    const turn: TurnState = {
      turnId: `turn-${turnCounter}`, model, status: "answering", round: 0, needsModel: true,
      pendingCalls: [], stopRequested: false,
    };
    session = {
      ...session, turnCounter, turn, approval: null,
      recentMessageIds: [...session.recentMessageIds, message.messageId].slice(-RECENT_ID_LIMIT),
    };
    sessionState.set(context, session);
    emit(context, { type: "turn-started", turnId: turn.turnId, model });
    return toStep<TurnRef>("CallModel", { turnId: turn.turnId }, { load: contextKeys(session) });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Decides what the answer needs next: a model call, a tool, an approval, or to finish."
class RouteTurn implements Step<TurnRef> {
  public getStepType(): string { return "RouteTurn"; }
  public getStepOptions(): StepOptions { return BASE.RouteTurn!; }
  public execute(context: Context, input: TurnRef): StepDecision {
    const session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd();
    const next = turn.pendingCalls[0];
    if (next) {
      return next.name === "searchFlights" || next.name === "readTravelPolicy"
        ? toStep<ToolRun>("RunReadOnlyTool", { turnId: turn.turnId, call: next })
        : toStep<ToolRun>("RequestApproval", { turnId: turn.turnId, call: next });
    }
    if (turn.needsModel) return toStep<TurnRef>("CallModel", input, { load: contextKeys(session) });
    return toStep<TurnRef>("FinishTurn", input);
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Calls the fast or careful model with summary plus recent messages and streams the text."
class CallModel implements Step<TurnRef> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "CallModel"; }
  public getStepOptions(): StepOptions { return BASE.CallModel!; }
  public async execute(context: AsyncContext, input: TurnRef): Promise<StepDecision> {
    const session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd();
    const messages = readMessages(context, session.summarizedThrough, session.nextSeq);
    emit(context, { type: "answer-started", turnId: turn.turnId, round: turn.round, attempt: context.attempt });
    const writer = answerText.bufferedText(context);
    const response = await this.travel.complete({
      model: turn.model, summary: session.summary, messages,
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(LONG - 30_000)]),
      onDelta: (delta) => writer.write(delta),
    });
    return toStep<AssistantOutput>(
      "RecordAssistantMessage",
      { turnId: turn.turnId, text: response.text, toolCalls: response.toolCalls.slice(0, MAX_TOOL_CALLS_PER_ANSWER) },
      { append: appendKeys(session.nextSeq) },
    );
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Commits the finished assistant message and its requested tool calls to history."
class RecordAssistantMessage implements Step<AssistantOutput> {
  public getStepType(): string { return "RecordAssistantMessage"; }
  public getStepOptions(): StepOptions { return BASE.RecordAssistantMessage!; }
  public execute(context: Context, input: AssistantOutput): StepDecision {
    let session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd(); // stopped: the unfinished answer is dropped
    const calls: ToolCall[] = input.toolCalls.map((call, index) => ({
      id: `${turn.turnId}-r${turn.round}-c${index}`, name: call.name, args: call.args,
    }));
    session = appendMessages(context, session, [
      { role: "assistant", text: input.text, model: turn.model, ...(calls.length ? { toolCalls: calls } : {}) },
    ]);
    sessionState.set(context, { ...session, turn: { ...turn, round: turn.round + 1, needsModel: false, pendingCalls: calls } });
    return toStep<TurnRef>("RouteTurn", { turnId: turn.turnId });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Runs a flight search or reads the travel policy; safe to repeat."
class RunReadOnlyTool implements Step<ToolRun> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "RunReadOnlyTool"; }
  public getStepOptions(): StepOptions { return BASE.RunReadOnlyTool!; }
  public async execute(context: AsyncContext, input: ToolRun): Promise<StepDecision> {
    const session = currentSession(context);
    if (!liveTurn(session, input.turnId)) return deadEnd();
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(20_000)]);
    const args = input.call.args as Record<string, string>;
    const result = input.call.name === "searchFlights"
      ? await this.travel.searchFlights({ from: args.from!, to: args.to!, date: args.date! }, signal)
      : await this.travel.readTravelPolicy(args.topic ?? "", signal);
    return toStep<ToolOutcome>("RecordToolResult",
      { turnId: input.turnId, callId: input.call.id, content: JSON.stringify(result) },
      { append: appendKeys(session.nextSeq) });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Turns an exhausted read-only tool into an error result the model can see."
class RecordReadToolFailure implements Step<ToolRun> {
  public getStepType(): string { return "RecordReadToolFailure"; }
  public getStepOptions(): StepOptions { return BASE.RecordReadToolFailure!; }
  public execute(context: Context, input: ToolRun): StepDecision {
    const session = currentSession(context);
    return toStep<ToolOutcome>("RecordToolResult",
      { turnId: input.turnId, callId: input.call.id, content: `Tool failed: ${context.recoveryError?.detail ?? "unknown error"}` },
      { append: appendKeys(session.nextSeq) });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Stores the exact booking or cancellation request so the employee can approve it, even after a reload."
class RequestApproval implements Step<ToolRun> {
  public getStepType(): string { return "RequestApproval"; }
  public getStepOptions(): StepOptions { return BASE.RequestApproval!; }
  public execute(context: Context, input: ToolRun): StepDecision {
    const session = currentSession(context);
    if (!liveTurn(session, input.turnId)) return deadEnd();
    const approval: Approval = {
      approvalId: input.call.id, turnId: input.turnId, call: input.call, description: describeCall(input.call),
    };
    sessionState.set(context, { ...session, approval });
    emit(context, { type: "approval-requested", turnId: input.turnId, approvalId: approval.approvalId });
    return toStep<ApprovalWait>("AwaitApproval", { turnId: input.turnId, approvalId: approval.approvalId });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits, with no deadline, for the employee's decision on the stored request, then runs or declines it."
class AwaitApproval implements Step<ApprovalWait> {
  public getStepType(): string { return "AwaitApproval"; }
  public getStepOptions(): StepOptions { return BASE.AwaitApproval!; }
  public waitFor(): ReturnType<typeof Wait.until> { return Wait.until(approvalDecisions.forOne()); }
  public execute(context: Context, input: ApprovalWait): StepDecision {
    const session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd();
    const [decision] = approvalDecisions.results(context);
    const approval = session.approval;
    if (!decision || !approval || decision.approvalId !== input.approvalId || approval.approvalId !== input.approvalId) {
      return toStep<ApprovalWait>("AwaitApproval", input); // stale or duplicate decision: keep waiting
    }
    if (!decision.approve) {
      sessionState.set(context, { ...session, approval: null });
      return toStep<ToolOutcome>("RecordToolResult",
        { turnId: turn.turnId, callId: approval.call.id, content: "The employee declined this request. Nothing was executed." },
        { append: appendKeys(session.nextSeq) });
    }
    // From this commit on the effect has started: Stop no longer cancels or discards it.
    sessionState.set(context, { ...session, approval: null, turn: { ...turn, executingCallId: approval.call.id } });
    const run: ToolRun = { turnId: turn.turnId, call: approval.call };
    return approval.call.name === "bookFlight"
      ? toStep<ToolRun>("BookFlight", run, { load: [] })
      : toStep<ToolRun>("CancelBooking", run, { load: [] });
  }
}

function effectReference(context: Context, call: ToolCall): string {
  return `${context.flowId}:${call.id}`; // stable across retries and recovery: the service dedupes on it
}
function chargeSignal(): AbortSignal {
  return AbortSignal.timeout(45_000); // deliberately not tied to Stop
}

// dex:group group-id:effects group-label:"Card effects"
// dex:explanation text:"Books the approved flight with a stable reference so a retry after a timeout cannot charge twice."
class BookFlight implements Step<ToolRun> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "BookFlight"; }
  public getStepOptions(): StepOptions { return BASE.BookFlight!; }
  public async execute(context: AsyncContext, input: ToolRun): Promise<StepDecision> {
    const result = await this.travel.bookFlight(input.call.args as unknown as FlightRequest, effectReference(context, input.call), chargeSignal());
    return toStep<ToolOutcome>("RecordToolResult",
      { turnId: input.turnId, callId: input.call.id, content: JSON.stringify({ status: "booked", ...result }) },
      { append: appendKeys(currentSession(context).nextSeq) });
  }
}

// dex:group group-id:effects group-label:"Card effects"
// dex:explanation text:"After retries are exhausted, repeats the booking with the same reference or records an unknown outcome."
class RecoverBooking implements Step<ToolRun> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "RecoverBooking"; }
  public getStepOptions(): StepOptions { return BASE.RecoverBooking!; }
  public async execute(context: AsyncContext, input: ToolRun): Promise<StepDecision> {
    const reference = effectReference(context, input.call);
    let content: string;
    try {
      // Safe: the service returns the existing booking for a reference it already accepted.
      const result = await this.travel.bookFlight(input.call.args as unknown as FlightRequest, reference, chargeSignal());
      content = JSON.stringify({ status: "booked", ...result });
    } catch (error) {
      content = JSON.stringify({
        status: "unknown",
        reference,
        attemptProgress: context.recoveryError?.attemptProgress ?? StepAttemptProgress.UNSPECIFIED,
        note: `Booking outcome could not be confirmed (${String(error)}). Do not rebook; verify reference ${reference} with the booking service.`,
      });
    }
    return toStep<ToolOutcome>("RecordToolResult", { turnId: input.turnId, callId: input.call.id, content },
      { append: appendKeys(currentSession(context).nextSeq) });
  }
}

// dex:group group-id:effects group-label:"Card effects"
// dex:explanation text:"Cancels the approved booking with a stable reference so a retry cannot credit twice."
class CancelBooking implements Step<ToolRun> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "CancelBooking"; }
  public getStepOptions(): StepOptions { return BASE.CancelBooking!; }
  public async execute(context: AsyncContext, input: ToolRun): Promise<StepDecision> {
    const result = await this.travel.cancelBooking(String(input.call.args.bookingId), effectReference(context, input.call), chargeSignal());
    return toStep<ToolOutcome>("RecordToolResult",
      { turnId: input.turnId, callId: input.call.id, content: JSON.stringify({ status: "canceled", ...result }) },
      { append: appendKeys(currentSession(context).nextSeq) });
  }
}

// dex:group group-id:effects group-label:"Card effects"
// dex:explanation text:"After retries are exhausted, repeats the cancellation with the same reference or records an unknown outcome."
class RecoverCancellation implements Step<ToolRun> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "RecoverCancellation"; }
  public getStepOptions(): StepOptions { return BASE.RecoverCancellation!; }
  public async execute(context: AsyncContext, input: ToolRun): Promise<StepDecision> {
    const reference = effectReference(context, input.call);
    let content: string;
    try {
      const result = await this.travel.cancelBooking(String(input.call.args.bookingId), reference, chargeSignal());
      content = JSON.stringify({ status: "canceled", ...result });
    } catch (error) {
      content = JSON.stringify({
        status: "unknown", reference,
        note: `Cancellation outcome could not be confirmed (${String(error)}). Do not retry blindly; verify reference ${reference}.`,
      });
    }
    return toStep<ToolOutcome>("RecordToolResult", { turnId: input.turnId, callId: input.call.id, content },
      { append: appendKeys(currentSession(context).nextSeq) });
  }
}

// dex:group group-id:tools group-label:"Tool results"
// dex:explanation text:"Commits one tool result to history, always, even after Stop, then continues or resolves the stopped answer."
class RecordToolResult implements Step<ToolOutcome> {
  public getStepType(): string { return "RecordToolResult"; }
  public getStepOptions(): StepOptions { return BASE.RecordToolResult!; }
  public execute(context: Context, input: ToolOutcome): StepDecision {
    let session = currentSession(context);
    const turn = session.turn;
    if (!turn || turn.turnId !== input.turnId || turn.status !== "answering") return deadEnd();
    const wasExecuting = turn.executingCallId === input.callId;
    const isPending = turn.pendingCalls.some((call) => call.id === input.callId);
    if (isPending) {
      session = appendMessages(context, session, [{ role: "tool", text: input.content, toolCallId: input.callId }]);
    }
    const remaining = turn.pendingCalls.filter((call) => call.id !== input.callId);
    const updated: TurnState = {
      ...turn,
      pendingCalls: remaining,
      needsModel: turn.needsModel || (isPending && remaining.length === 0),
      ...(wasExecuting ? { executingCallId: undefined } : {}),
    };
    sessionState.set(context, { ...session, turn: updated });
    emit(context, { type: "tool-result", turnId: turn.turnId, callId: input.callId });
    if (turn.stopRequested) {
      // The Stop RPC scheduled the resolver unless this call was already executing.
      return wasExecuting
        ? toStep<TurnRef>("ResolveStoppedTurn", { turnId: turn.turnId }, { append: appendKeys(session.nextSeq) })
        : deadEnd();
    }
    return toStep<TurnRef>("RouteTurn", { turnId: turn.turnId });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Marks the answer complete and decides whether history needs summarizing."
class FinishTurn implements Step<TurnRef> {
  public getStepType(): string { return "FinishTurn"; }
  public getStepOptions(): StepOptions { return BASE.FinishTurn!; }
  public execute(context: Context, input: TurnRef): StepDecision {
    const session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd();
    const next: Session = { ...session, turn: { ...turn, status: "idle", needsModel: false }, approval: null };
    sessionState.set(context, next);
    emit(context, { type: "turn-ended", turnId: turn.turnId, reason: "completed" });
    return afterTurn(next);
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Ends an answer whose model call failed after all retries with a visible note, so the queue keeps moving."
class FailTurn implements Step<TurnRef> {
  public getStepType(): string { return "FailTurn"; }
  public getStepOptions(): StepOptions { return BASE.FailTurn!; }
  public execute(context: Context, input: TurnRef): StepDecision {
    let session = currentSession(context);
    const turn = liveTurn(session, input.turnId);
    if (!turn) return deadEnd();
    session = appendMessages(context, session, [{ role: "note", text: "The assistant could not produce an answer. Please try again." }]);
    session = { ...session, turn: { ...turn, status: "idle", needsModel: false, pendingCalls: [] }, approval: null };
    sessionState.set(context, session);
    emit(context, { type: "turn-ended", turnId: turn.turnId, reason: "failed" });
    return afterTurn(session);
  }
}

// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Finishes a stopped answer: keeps everything committed, cancels unstarted tool calls, and reopens the queue."
class ResolveStoppedTurn implements Step<TurnRef> {
  public getStepType(): string { return "ResolveStoppedTurn"; }
  public getStepOptions(): StepOptions { return BASE.ResolveStoppedTurn!; }
  public execute(context: Context, input: TurnRef): StepDecision {
    let session = currentSession(context);
    const turn = session.turn;
    if (!turn || turn.turnId !== input.turnId || turn.status !== "answering" || !turn.stopRequested) return deadEnd();
    if (turn.executingCallId) return deadEnd(); // its record Step resolves after keeping the result
    session = appendMessages(context, session, [
      ...turn.pendingCalls.map((call) => ({
        role: "tool" as const, toolCallId: call.id, text: "Canceled: the employee pressed Stop before this ran.",
      })),
      { role: "note" as const, text: "The employee stopped this answer." },
    ]);
    session = { ...session, turn: { ...turn, status: "idle", pendingCalls: [], needsModel: false }, approval: null };
    sessionState.set(context, session);
    emit(context, { type: "turn-ended", turnId: turn.turnId, reason: "stopped" });
    return afterTurn(session);
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Summarizes older messages for the model; the full history stays stored and readable."
class SummarizeHistory implements Step<SummaryRef> {
  public constructor(private readonly travel: TravelServices) {}
  public getStepType(): string { return "SummarizeHistory"; }
  public getStepOptions(): StepOptions { return BASE.SummarizeHistory!; }
  public async execute(context: AsyncContext, input: SummaryRef): Promise<StepDecision> {
    const session = currentSession(context);
    const messages = readMessages(context, session.summarizedThrough, input.through);
    const summary = await this.travel.summarize(session.summary, messages);
    return toStep<SummaryOutput>("RecordSummary", { through: input.through, summary });
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Stores the new summary and moves the summarized boundary forward, then reopens the queue."
class RecordSummary implements Step<SummaryOutput> {
  public getStepType(): string { return "RecordSummary"; }
  public getStepOptions(): StepOptions { return BASE.RecordSummary!; }
  public execute(context: Context, input: SummaryOutput): StepDecision {
    const session = currentSession(context);
    const next: Session = input.through > session.summarizedThrough
      ? { ...session, summary: input.summary, summarizedThrough: input.through }
      : session;
    sessionState.set(context, next);
    return toStep<void>("AwaitUserMessage", undefined, { append: appendKeys(next.nextSeq) });
  }
}

// ---- Flow ------------------------------------------------------------------------------
export interface ConversationSnapshot {
  readonly nextSeq: number;
  readonly summarizedThrough: number;
  readonly summary: string;
  readonly newestChunkKey: string;
  readonly turn: TurnState | null;
  readonly approval: Approval | null;
  readonly modelPreference: ModelChoice;
  readonly queued: readonly { readonly messageId: string; readonly text: string }[];
}
export interface HistoryPage {
  readonly chunkKey: string;
  readonly messages: readonly ChatMessage[]; // newest first
  readonly olderChunkKey: string | undefined;
}
export interface StopResult {
  readonly stopped: boolean;
  readonly reason: string;
}

const CANCEL_SAFE_STEPS = [
  "RouteTurn", "CallModel", "RecordAssistantMessage", "RunReadOnlyTool", "RequestApproval", "AwaitApproval",
].map((type) => new StepRef(type));

export class TravelConversationFlow implements Flow<void> {
  private readonly steps: Step<any>[];
  private readonly awaitUserMessage = new AwaitUserMessage();

  public constructor(travel: TravelServices) {
    this.steps = [
      new RouteTurn(), new CallModel(travel), new RecordAssistantMessage(), new RunReadOnlyTool(travel),
      new RecordReadToolFailure(), new RequestApproval(), new AwaitApproval(), new BookFlight(travel),
      new RecoverBooking(travel), new CancelBooking(travel), new RecoverCancellation(travel),
      new RecordToolResult(), new FinishTurn(), new FailTurn(), new ResolveStoppedTurn(),
      new SummarizeHistory(travel), new RecordSummary(),
    ];
  }
  public getFlowType(): string { return "TravelConversationFlow"; }
  public getSteps(): StepList<void> {
    return StepList.startStep(this.awaitUserMessage).otherSteps(...this.steps);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [sessionState, modelPreference, historyChunks],
      channels: [userMessages, approvalDecisions],
      streams: [answerText, turnEvents],
    };
  }

  // -- RPCs: the only external write path --------------------------------------------------
  /** Queues a message. Publishing needs no lock, so sends never conflict with a running answer. */
  public sendUserMessage(_context: Context, input: UserMessageInput): RPCResult<{ accepted: boolean; reason?: string }> {
    if (!input?.messageId || typeof input.text !== "string" || input.text.trim() === "") {
      return { output: { accepted: false, reason: "messageId and non-empty text are required" } };
    }
    userMessages.publish(_context, { messageId: input.messageId, text: input.text });
    return { output: { accepted: true } };
  }

  /** Accepts a decision only for the approval currently shown to the employee. */
  public submitApprovalDecision(context: Context, input: ApprovalDecision): RPCResult<{ accepted: boolean; reason?: string }> {
    const pending = currentSession(context).approval;
    if (!pending || pending.approvalId !== input.approvalId) {
      return { output: { accepted: false, reason: "no such approval is waiting" } };
    }
    approvalDecisions.publish(context, { approvalId: input.approvalId, approve: input.approve === true });
    return { output: { accepted: true } };
  }

  public stopCurrentAnswer(context: Context, input: { turnId?: string }): RPCResult<StopResult> {
    const session = currentSession(context);
    const turn = session.turn;
    if (!turn || turn.status !== "answering") return { output: { stopped: false, reason: "no answer in progress" } };
    if (input?.turnId && input.turnId !== turn.turnId) return { output: { stopped: false, reason: "that answer already ended" } };
    if (turn.stopRequested) return { output: { stopped: true, reason: "already stopping" } };
    sessionState.set(context, { ...session, turn: { ...turn, stopRequested: true }, approval: null });
    if (turn.executingCallId) {
      // A started booking/cancellation finishes; its record Step keeps the result and then resolves the answer.
      return { output: { stopped: true, reason: "a started card operation will finish and its result is kept" } };
    }
    return {
      output: { stopped: true, reason: "stopped" },
      cancelingSteps: CANCEL_SAFE_STEPS,
      nextSteps: [movement<TurnRef>("ResolveStoppedTurn", { turnId: turn.turnId }, { append: appendKeys(session.nextSeq) })],
    };
  }

  public setModelPreference(context: Context, choice: string): RPCResult<{ accepted: boolean; appliesFrom: string }> {
    if (choice !== "fast" && choice !== "careful") return { output: { accepted: false, appliesFrom: "" } };
    modelPreference.set(context, choice);
    return { output: { accepted: true, appliesFrom: "next answer" } };
  }

  public getConversationSnapshot(context: Context): RPCResult<ConversationSnapshot> {
    const session = currentSession(context);
    return {
      output: {
        nextSeq: session.nextSeq, summarizedThrough: session.summarizedThrough, summary: session.summary,
        newestChunkKey: chunkKey(Math.max(session.nextSeq - 1, 0)),
        turn: session.turn, approval: session.approval,
        modelPreference: modelPreference.get(context) ?? "fast",
        queued: userMessages.pendingMessages(context).map((m) => ({ messageId: m.value.messageId, text: m.value.text })),
      },
    };
  }

  /** One chunk of history, newest first. The caller selects the chunk instance through the invoke options. */
  public getHistoryPage(context: Context, input: { chunkKey: string }): RPCResult<HistoryPage> {
    if (!/^\d{12}$/.test(input?.chunkKey ?? "") || Number(input.chunkKey) % 100 !== 0) {
      throw new RangeError("invalid history page token");
    }
    const messages = [...(historyChunks.get(context, input.chunkKey)?.messages ?? [])].reverse();
    return { output: { chunkKey: input.chunkKey, messages, olderChunkKey: olderChunkKey(input.chunkKey) } };
  }
}

declareRPCMethod(TravelConversationFlow, "sendUserMessage", {});
declareRPCMethod(TravelConversationFlow, "submitApprovalDecision", {});
declareRPCMethod(TravelConversationFlow, "stopCurrentAnswer", { isTransactional: true, lockAttributes: [sessionState.lock()] });
declareRPCMethod(TravelConversationFlow, "setModelPreference", { inputCodec: stringCodec });
declareRPCMethod(TravelConversationFlow, "getConversationSnapshot", { loadChannels: [userMessages] });
declareRPCMethod(TravelConversationFlow, "getHistoryPage", {});
