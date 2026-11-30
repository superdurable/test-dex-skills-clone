// One durable conversation per employee. See README.md for the design.
import {
  Attribute, AttributeMap, Channel, ExecuteFailure, Stream, StepList, StepMovement, StepAttemptProgress, Wait,
  declareRPCMethod, deadEnd, goTo, jsonCodec, stringCodec, voidCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import type { TravelServices } from "./services.js";
import {
  CHUNK_SIZE, MAX_MESSAGE_CHARS, MAX_TOOL_CALLS_PER_ANSWER, WRITE_TOOLS,
  type ApprovalDecision, type AssistantSnapshot, type ChatMessage, type ConversationMeta, type MessageDraft,
  type MessagesPage, type ModelChoice, type ModelOutput, type Summary, type ToolCall, type TurnEvent,
  type TurnPhase, type TurnState,
} from "./types.js";

// ---------------------------------------------------------------- durable state

/** Committed history lives in chunks; only these fixed instances are ever loaded by Steps. */
const chunks = new AttributeMap("message-chunks", jsonCodec<ChatMessage[]>()); // "current", "prev", "toSummarize", and immutable 12-digit archive keys
const conversationMeta = new Attribute("conversation-meta", jsonCodec<ConversationMeta>());
const summary = new Attribute("summary", jsonCodec<Summary>());
const turnState = new Attribute("turn", jsonCodec<TurnState>());
const modelPreference = new Attribute("model-preference", stringCodec);

const userMessages = new Channel("user-messages", stringCodec); // queued, FIFO
const approvalDecisions = new Channel("approval-decisions", jsonCodec<ApprovalDecision>());

const answerText = new Stream("answer-text", stringCodec, 1 << 20); // best-effort live tokens
const turnEvents = new Stream("turn-events", jsonCodec<TurnEvent>(), 1 << 16);

const RECENT_LIMIT = 120; // most messages sent to the model besides the summary
const EMPTY_META: ConversationMeta = { nextSeq: 0, currentStart: 0, summaryPending: false };
const EMPTY_SUMMARY: Summary = { text: "", throughSeq: 0 };

/** Every Step that appends history or changes the turn declares exactly these locks and loads. */
const WRITER_LOCKS = [
  turnState.lock(), conversationMeta.lock(), chunks.lock("current"), chunks.lock("prev"), chunks.lock("toSummarize"),
];
const HISTORY_LOADS = [chunks.load("current"), chunks.load("prev"), chunks.load("toSummarize")];

export const pageKey = (firstSeq: number): string => String(firstSeq).padStart(12, "0");
const PAGE_TOKEN = /^(current|\d{12})$/;

// ---------------------------------------------------------------- helpers

interface TurnRef { readonly turnId: string; readonly epoch: number }

function isCurrent(turn: TurnState | undefined, ref: TurnRef, phases: readonly TurnPhase[]): turn is TurnState {
  return turn !== undefined && turn.turnId === ref.turnId && turn.epoch === ref.epoch && phases.includes(turn.phase);
}

/** Appends messages; archives a full chunk by immutable key. Returns the new meta. */
function appendMessages(context: Context, drafts: readonly MessageDraft[]): ConversationMeta {
  let meta = conversationMeta.get(context) ?? EMPTY_META;
  let current = [...(chunks.get(context, "current") ?? [])];
  for (const draft of drafts) {
    current.push({ ...draft, seq: meta.nextSeq });
    meta = { ...meta, nextSeq: meta.nextSeq + 1 };
    if (current.length >= CHUNK_SIZE) {
      const oldPrev = chunks.get(context, "prev");
      if (oldPrev) { // it leaves the model's window: it waits for compaction
        chunks.set(context, "toSummarize", [...(chunks.get(context, "toSummarize") ?? []), ...oldPrev]);
        meta = { ...meta, summaryPending: true };
      }
      chunks.set(context, pageKey(meta.currentStart), current); // immutable archive for paging
      chunks.set(context, "prev", current);
      current = [];
      meta = { ...meta, currentStart: meta.nextSeq };
    }
  }
  chunks.set(context, "current", current);
  conversationMeta.set(context, meta);
  return meta;
}

/** Closes the answer. Returns whether a compaction is due. */
function closeTurn(context: Context, turn: TurnState, meta: ConversationMeta, kind: "finished" | "stopped"): boolean {
  turnState.set(context, {
    ...turn, phase: "idle", epoch: turn.epoch + 1, stopRequested: false, openCalls: [], pendingApproval: undefined,
  });
  turnEvents.write(context, { turnId: turn.turnId, kind });
  return meta.summaryPending;
}

function modelContext(context: Context): { summary: string; messages: ChatMessage[] } {
  const covered = summary.get(context) ?? EMPTY_SUMMARY;
  const all = [
    ...(chunks.get(context, "toSummarize") ?? []), ...(chunks.get(context, "prev") ?? []), ...(chunks.get(context, "current") ?? []),
  ].filter((message) => message.seq >= covered.throughSeq);
  return { summary: covered.text, messages: all.slice(-RECENT_LIMIT) };
}

const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

// ---------------------------------------------------------------- Steps

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Takes the next queued message in order and opens an answer for it."
class AwaitUserMessage implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "AwaitUserMessage"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: [...WRITER_LOCKS, modelPreference.lock()], executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public waitFor(): Wait { return Wait.until(userMessages.forOne()); }
  public execute(context: Context): StepDecision {
    const [text] = userMessages.results(context);
    const meta = appendMessages(context, [{ role: "user", text: text ?? "" }]);
    const turnId = `t${meta.nextSeq - 1}`;
    turnState.set(context, {
      turnId, model: (modelPreference.get(context) as ModelChoice | undefined) ?? "fast", // fixed for this whole answer
      phase: "model", epoch: 1, stopRequested: false, toolCalls: 0, openCalls: [],
    });
    turnEvents.write(context, { turnId, kind: "started" });
    return goTo(CallModel, { turnId, epoch: 1 });
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Calls the chosen model and streams its words; takes no lock so Stop is never blocked."
class CallModel implements Step<TurnRef> {
  public constructor(private readonly services: TravelServices) {}
  public getStepType(): string { return "CallModel"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 5 * 60_000, heartbeatTimeoutMs: 2 * 60_000,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 1_000 },
      executeLoadAttributeMapInstances: HISTORY_LOADS,
      executeFailure: ExecuteFailure.proceedTo(ModelFailed),
    };
  }
  public async execute(context: AsyncContext, ref: TurnRef): Promise<StepDecision> {
    const turn = turnState.get(context);
    if (!isCurrent(turn, ref, ["model"])) return deadEnd(); // overtaken by Stop
    const { summary: summaryText, messages } = modelContext(context);
    const live = answerText.bufferedText(context);
    const output = await this.services.callModel(
      { model: turn.model, summary: summaryText, messages }, (delta) => live.write(delta), context.cancellationSignal,
    );
    return goTo(CommitModelOutput, { ...ref, output });
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Saves the model's output, then routes to the answer's end, a read tool, or an approval."
class CommitModelOutput implements Step<TurnRef & { output: ModelOutput }> {
  public getStepType(): string { return "CommitModelOutput"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: WRITER_LOCKS, executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public execute(context: Context, input: TurnRef & { output: ModelOutput }): StepDecision {
    const turn = turnState.get(context);
    if (!isCurrent(turn, input, ["model"])) return deadEnd();
    const { output } = input;
    if (output.kind === "text" || turn.toolCalls >= MAX_TOOL_CALLS_PER_ANSWER) {
      const text = output.kind === "text" ? output.text : "I reached the tool limit for one answer.";
      const meta = appendMessages(context, [{ role: "assistant", text, turnId: turn.turnId }]);
      return closeTurn(context, turn, meta, "finished") ? goTo(CompactHistory, undefined) : goTo(AwaitUserMessage, undefined);
    }
    const call: ToolCall = { id: `${turn.turnId}-c${turn.toolCalls + 1}`, name: output.name, args: output.args };
    appendMessages(context, [{ role: "assistant", text: output.text, turnId: turn.turnId, toolCall: call }]);
    const epoch = turn.epoch + 1;
    if (WRITE_TOOLS.includes(call.name)) {
      turnState.set(context, {
        ...turn, phase: "approval", epoch, toolCalls: turn.toolCalls + 1, openCalls: [call],
        pendingApproval: { approvalId: call.id, toolCall: call, status: "waiting" },
      });
      return goTo(AwaitApproval, { turnId: turn.turnId, epoch, approvalId: call.id });
    }
    turnState.set(context, { ...turn, phase: "readTool", epoch, toolCalls: turn.toolCalls + 1, openCalls: [call] });
    return goTo(RunReadTool, { turnId: turn.turnId, epoch, call });
  }
}

// dex:group group-id:model group-label:"Model"
// dex:explanation text:"Ends an answer whose model call kept failing, with a visible apology."
class ModelFailed implements Step<TurnRef> {
  public getStepType(): string { return "ModelFailed"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: WRITER_LOCKS, executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public execute(context: Context, ref: TurnRef): StepDecision {
    const turn = turnState.get(context);
    if (!isCurrent(turn, ref, ["model"])) return deadEnd();
    const meta = appendMessages(context, [
      { role: "assistant", text: "Sorry, I could not produce an answer. Please try again.", turnId: turn.turnId },
    ]);
    return closeTurn(context, turn, meta, "finished") ? goTo(CompactHistory, undefined) : goTo(AwaitUserMessage, undefined);
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Runs flight search or policy lookup; harmless, retryable and cancellable."
class RunReadTool implements Step<TurnRef & { call: ToolCall }> {
  public constructor(private readonly services: TravelServices) {}
  public getStepType(): string { return "RunReadTool"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 3, initialIntervalMs: 1_000 },
      executeFailure: ExecuteFailure.proceedTo(ReadToolFailed),
    };
  }
  public async execute(context: Context, input: TurnRef & { call: ToolCall }): Promise<StepDecision> {
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(20_000)]);
    const text = input.call.name === "searchFlights"
      ? await this.services.searchFlights({ ...input.call.args }, signal)
      : await this.services.readTravelPolicy(signal);
    return goTo(CommitToolResult, { turnId: input.turnId, epoch: input.epoch, callId: input.call.id, text });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Reports a failed read tool to the model as its result."
class ReadToolFailed implements Step<TurnRef & { call: ToolCall }> {
  public getStepType(): string { return "ReadToolFailed"; }
  public execute(context: Context, input: TurnRef & { call: ToolCall }): StepDecision {
    const text = `Tool ${input.call.name} failed: ${context.recoveryError?.detail ?? "unknown error"}`;
    return goTo(CommitToolResult, { turnId: input.turnId, epoch: input.epoch, callId: input.call.id, text });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits, without deadline, for the employee's yes or no on the exact pending request."
class AwaitApproval implements Step<TurnRef & { approvalId: string }> {
  public getStepType(): string { return "AwaitApproval"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: WRITER_LOCKS, executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public waitFor(): Wait { return Wait.until(approvalDecisions.forOne()); }
  public execute(context: Context, input: TurnRef & { approvalId: string }): StepDecision {
    const turn = turnState.get(context);
    if (!isCurrent(turn, input, ["approval"]) || !turn.pendingApproval) return deadEnd();
    const [decision] = approvalDecisions.results(context);
    if (!decision || decision.approvalId !== input.approvalId) return goTo(AwaitApproval, input); // stale decision: keep waiting
    const call = turn.pendingApproval.toolCall; // the stored request, never one sent with the decision
    if (!decision.approve) {
      appendMessages(context, [{
        role: "tool", text: "The employee declined this request. Nothing was done.", turnId: turn.turnId, toolCallId: call.id,
      }]);
      const epoch = turn.epoch + 1;
      turnState.set(context, { ...turn, phase: "model", epoch, openCalls: [], pendingApproval: undefined });
      return goTo(CallModel, { turnId: turn.turnId, epoch });
    }
    turnState.set(context, { ...turn, phase: "effect", pendingApproval: { ...turn.pendingApproval, status: "executing" } });
    return goTo(ExecuteWriteTool, { turnId: turn.turnId, epoch: turn.epoch, call });
  }
}

/** Caller-chosen reference of the charge or credit; the same on every retry of this call. */
const operationReference = (flowId: string, call: ToolCall): string =>
  `${call.name === "bookFlight" ? "bk" : "cx"}-${flowId}-${call.id}`;

// dex:group group-id:effects group-label:"Money-moving tools"
// dex:explanation text:"Books or cancels once, with a caller-chosen reference; Stop never cancels it."
class ExecuteWriteTool implements Step<TurnRef & { call: ToolCall }> {
  public constructor(private readonly services: TravelServices) {}
  public getStepType(): string { return "ExecuteWriteTool"; }
  public getStepOptions(): StepOptions {
    return {
      executeDurability: "sync", executeMethodTimeoutMs: 60_000,
      // Safe retries: the service dedupes on the reference, which is identical on every attempt.
      executeRetry: { maximumAttempts: 4, initialIntervalMs: 1_000 },
      executeFailure: ExecuteFailure.proceedTo(RecoverWriteTool),
    };
  }
  public async execute(context: Context, input: TurnRef & { call: ToolCall }): Promise<StepDecision> {
    const { call } = input;
    const reference = operationReference(context.flowId, call);
    const signal = AbortSignal.timeout(15_000); // attempt budget only; deliberately not the Step's cancellation signal
    let text: string;
    if (call.name === "bookFlight") {
      const booking = await this.services.bookFlight({ reference, flightId: call.args.flightId ?? "" }, signal);
      text = `Booked ${call.args.flightId}. Confirmation ${booking.confirmation}. Booking reference ${reference}. Charged ${money(booking.chargedCents)}.`;
    } else {
      const result = await this.services.cancelBooking({ reference, bookingReference: call.args.bookingReference ?? "" }, signal);
      text = `Cancelled ${result.reference}. Credited ${money(result.creditedCents)}. Cancellation reference ${reference}.`;
    }
    return goTo(CommitToolResult, { turnId: input.turnId, epoch: input.epoch, callId: call.id, text });
  }
}

// dex:group group-id:effects group-label:"Money-moving tools"
// dex:explanation text:"After retries ran out, asks the service by reference whether the effect happened."
class RecoverWriteTool implements Step<TurnRef & { call: ToolCall }> {
  public constructor(private readonly services: TravelServices) {}
  public getStepType(): string { return "RecoverWriteTool"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 5, initialIntervalMs: 1_000 } };
  }
  public async execute(context: Context, input: TurnRef & { call: ToolCall }): Promise<StepDecision> {
    const reference = operationReference(context.flowId, input.call);
    const known = await this.services.lookupOperation(reference, AbortSignal.timeout(15_000));
    const neverStarted = context.recoveryError?.attemptProgress === StepAttemptProgress.NOT_STARTED;
    let text: string;
    if (known) {
      text = `${input.call.name === "bookFlight" ? "Booking" : "Cancellation"} completed (confirmed by lookup). Reference ${reference}.`;
    } else if (neverStarted) {
      text = `The ${input.call.name} request did not run. Nothing was charged or credited.`;
    } else {
      text = `The outcome of ${input.call.name} is unknown. Reference ${reference}. Please verify before retrying.`;
    }
    return goTo(CommitToolResult, { turnId: input.turnId, epoch: input.epoch, callId: input.call.id, text });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Always keeps a tool's result; then continues the answer, or ends it if Stop was pressed."
class CommitToolResult implements Step<TurnRef & { callId: string; text: string }> {
  public getStepType(): string { return "CommitToolResult"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: WRITER_LOCKS, executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public execute(context: Context, input: TurnRef & { callId: string; text: string }): StepDecision {
    const turn = turnState.get(context);
    if (!isCurrent(turn, input, ["readTool", "effect"])) return deadEnd();
    const drafts: MessageDraft[] = [{ role: "tool", text: input.text, turnId: turn.turnId, toolCallId: input.callId }];
    if (turn.stopRequested) {
      drafts.push({ role: "system", text: "Answer stopped by the employee.", turnId: turn.turnId });
      const meta = appendMessages(context, drafts);
      return closeTurn(context, turn, meta, "stopped") ? goTo(CompactHistory, undefined) : goTo(AwaitUserMessage, undefined);
    }
    appendMessages(context, drafts);
    const epoch = turn.epoch + 1;
    turnState.set(context, { ...turn, phase: "model", epoch, openCalls: [], pendingApproval: undefined });
    return goTo(CallModel, { turnId: turn.turnId, epoch });
  }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Finishes an answer that Stop ended: closes unanswered tool calls and records the stop."
class ResolveStoppedTurn implements Step<TurnRef> {
  public getStepType(): string { return "ResolveStoppedTurn"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: WRITER_LOCKS, executeLoadAttributeMapInstances: HISTORY_LOADS };
  }
  public execute(context: Context, ref: TurnRef): StepDecision {
    const turn = turnState.get(context);
    if (!isCurrent(turn, ref, ["resolving"])) return deadEnd();
    const drafts: MessageDraft[] = turn.openCalls.map((call) => ({
      role: "tool" as const, text: "Canceled: the employee stopped the answer before this ran.", turnId: turn.turnId, toolCallId: call.id,
    }));
    drafts.push({ role: "system", text: "Answer stopped by the employee.", turnId: turn.turnId });
    const meta = appendMessages(context, drafts);
    return closeTurn(context, turn, meta, "stopped") ? goTo(CompactHistory, undefined) : goTo(AwaitUserMessage, undefined);
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Folds messages that left the model's window into the running summary; history stays intact."
class CompactHistory implements Step<void> {
  public readonly inputCodec = voidCodec;
  public constructor(private readonly services: TravelServices) {}
  public getStepType(): string { return "CompactHistory"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 2 * 60_000, executeRetry: { maximumAttempts: 3, initialIntervalMs: 1_000 },
      executeLockAttributes: [summary.lock(), conversationMeta.lock(), chunks.lock("toSummarize")],
      executeLoadAttributeMapInstances: [chunks.load("toSummarize")],
      executeFailure: ExecuteFailure.proceedTo(CompactionFailed),
    };
  }
  public async execute(context: Context): Promise<StepDecision> {
    const pending = chunks.get(context, "toSummarize") ?? [];
    const last = pending[pending.length - 1];
    if (last) {
      const covered = summary.get(context) ?? EMPTY_SUMMARY;
      const text = await this.services.summarize(covered.text, pending, AbortSignal.timeout(60_000));
      summary.set(context, { text, throughSeq: last.seq + 1 });
      chunks.delete(context, "toSummarize");
    }
    conversationMeta.set(context, { ...(conversationMeta.get(context) ?? EMPTY_META), summaryPending: false });
    return goTo(AwaitUserMessage, undefined);
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"If summarising keeps failing, records a placeholder so answers are never blocked."
class CompactionFailed implements Step<void> {
  public readonly inputCodec = voidCodec;
  public getStepType(): string { return "CompactionFailed"; }
  public getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [summary.lock(), conversationMeta.lock(), chunks.lock("toSummarize")],
      executeLoadAttributeMapInstances: [chunks.load("toSummarize")],
    };
  }
  public execute(context: Context): StepDecision {
    const pending = chunks.get(context, "toSummarize") ?? [];
    const last = pending[pending.length - 1];
    if (last) {
      const covered = summary.get(context) ?? EMPTY_SUMMARY;
      summary.set(context, { text: `${covered.text} [${pending.length} messages not summarised]`.trim(), throughSeq: last.seq + 1 });
      chunks.delete(context, "toSummarize");
    }
    conversationMeta.set(context, { ...(conversationMeta.get(context) ?? EMPTY_META), summaryPending: false });
    return goTo(AwaitUserMessage, undefined);
  }
}

// ---------------------------------------------------------------- Flow and RPCs

export class TravelAssistantFlow implements Flow<void> {
  private readonly awaitUserMessage = new AwaitUserMessage();
  private readonly callModel: CallModel;
  private readonly commitModelOutput = new CommitModelOutput();
  private readonly modelFailed = new ModelFailed();
  private readonly runReadTool: RunReadTool;
  private readonly readToolFailed = new ReadToolFailed();
  private readonly awaitApproval = new AwaitApproval();
  private readonly executeWriteTool: ExecuteWriteTool;
  private readonly recoverWriteTool: RecoverWriteTool;
  private readonly commitToolResult = new CommitToolResult();
  private readonly resolveStoppedTurn = new ResolveStoppedTurn();
  private readonly compactHistory: CompactHistory;
  private readonly compactionFailed = new CompactionFailed();

  public constructor(services: TravelServices) {
    this.callModel = new CallModel(services);
    this.runReadTool = new RunReadTool(services);
    this.executeWriteTool = new ExecuteWriteTool(services);
    this.recoverWriteTool = new RecoverWriteTool(services);
    this.compactHistory = new CompactHistory(services);
  }

  public getFlowType(): string { return "TravelAssistantFlow"; }

  public getSteps(): StepList<void> {
    return StepList.startStep(this.awaitUserMessage).otherSteps(
      this.callModel, this.commitModelOutput, this.modelFailed, this.runReadTool, this.readToolFailed,
      this.awaitApproval, this.executeWriteTool, this.recoverWriteTool, this.commitToolResult,
      this.resolveStoppedTurn, this.compactHistory, this.compactionFailed,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [chunks, conversationMeta, summary, turnState, modelPreference],
      channels: [userMessages, approvalDecisions],
      streams: [answerText, turnEvents],
    };
  }

  /** Queue a message. Transactional, so a retry with the same request ID never queues it twice. */
  public sendMessage(context: Context, text: string): RPCResult<string> {
    const trimmed = text.trim();
    if (trimmed.length === 0) return { output: "rejected-empty" };
    if (trimmed.length > MAX_MESSAGE_CHARS) return { output: "rejected-too-long" };
    userMessages.publish(context, trimmed);
    return { output: "queued" };
  }

  /** Stop the answer with this turn ID. Ends it at once unless a booking or cancellation is already running. */
  public stopAnswer(context: Context, input: { turnId: string }): RPCResult<string> {
    const turn = turnState.get(context);
    if (!turn || turn.turnId !== input.turnId || turn.phase === "idle" || turn.phase === "resolving") {
      return { output: "not-current" };
    }
    if (turn.phase === "effect") { // a started booking/cancellation finishes; its result is kept
      turnState.set(context, { ...turn, stopRequested: true });
      return { output: "stopping-after-effect" };
    }
    const epoch = turn.epoch + 1; // overtakes every Step of the old epoch
    turnState.set(context, { ...turn, phase: "resolving", epoch, stopRequested: true });
    return {
      output: "stopped",
      cancelingSteps: [CallModel, RunReadTool, AwaitApproval],
      nextSteps: [StepMovement.of(ResolveStoppedTurn, { turnId: turn.turnId, epoch })],
    };
  }

  /** The employee's yes or no for the pending approval. */
  public decideApproval(context: Context, decision: ApprovalDecision): RPCResult<string> {
    const pending = turnState.get(context)?.pendingApproval;
    const turn = turnState.get(context);
    if (!turn || !pending || pending.approvalId !== decision.approvalId || pending.status !== "waiting") {
      return { output: "no-such-approval" };
    }
    turnState.set(context, { ...turn, pendingApproval: { ...pending, status: "decided" } });
    approvalDecisions.publish(context, { approvalId: decision.approvalId, approve: decision.approve });
    return { output: "accepted" };
  }

  /** Applies from the next answer: the turn copies the preference when it starts. */
  public setModelPreference(context: Context, choice: string): RPCResult<string> {
    if (choice !== "fast" && choice !== "careful") return { output: "rejected" };
    modelPreference.set(context, choice);
    return { output: choice };
  }

  /** Everything a reloaded screen needs besides history pages. */
  public getAssistantState(context: Context): RPCResult<AssistantSnapshot> {
    const meta = conversationMeta.get(context) ?? EMPTY_META;
    return {
      output: {
        modelPreference: (modelPreference.get(context) as ModelChoice | undefined) ?? "fast",
        turn: turnState.get(context),
        queued: userMessages.pendingMessages(context).map((m) => ({ messageId: m.messageId, text: m.value })),
        nextSeq: meta.nextSeq,
        summaryThroughSeq: (summary.get(context) ?? EMPTY_SUMMARY).throughSeq,
        newestPageToken: "current",
      },
    };
  }

  /** One page of history. The caller loads exactly chunks[pageToken] with the invocation options. */
  public getMessagesPage(context: Context, input: { pageToken: string }): RPCResult<MessagesPage> {
    const meta = conversationMeta.get(context) ?? EMPTY_META;
    const token = input.pageToken;
    if (!PAGE_TOKEN.test(token)) throw new RangeError(`invalid page token ${token}`);
    const first = token === "current" ? meta.currentStart : Number(token);
    if (first > meta.currentStart || (token !== "current" && (first === meta.currentStart || first % CHUNK_SIZE !== 0))) {
      throw new RangeError(`unknown page token ${token}`);
    }
    return {
      output: {
        pageToken: token,
        messages: chunks.get(context, token) ?? [],
        olderPageToken: first > 0 ? pageKey(first - CHUNK_SIZE) : undefined,
      },
    };
  }
}

declareRPCMethod(TravelAssistantFlow, "sendMessage", { inputCodec: stringCodec, outputCodec: stringCodec, isTransactional: true });
declareRPCMethod(TravelAssistantFlow, "stopAnswer", { lockAttributes: [turnState.lock()], outputCodec: stringCodec });
declareRPCMethod(TravelAssistantFlow, "decideApproval", { lockAttributes: [turnState.lock()], outputCodec: stringCodec });
declareRPCMethod(TravelAssistantFlow, "setModelPreference", { lockAttributes: [modelPreference.lock()], inputCodec: stringCodec, outputCodec: stringCodec });
declareRPCMethod(TravelAssistantFlow, "getAssistantState", { loadChannels: [userMessages] });
declareRPCMethod(TravelAssistantFlow, "getMessagesPage", {});

export { answerText, turnEvents, chunks };
