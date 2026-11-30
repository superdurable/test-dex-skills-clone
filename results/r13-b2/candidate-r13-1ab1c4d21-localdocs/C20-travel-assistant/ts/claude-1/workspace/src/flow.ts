import {
  Attribute, AttributeMap, Channel, ExecuteFailure, Stream, StepList, StepMovement, StepRef, Wait,
  deadEnd, goTo, jsonCodec, stringCodec, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  chat, PermanentToolError, READ_TOOLS, runReadTool, runWriteTool, WRITE_TOOLS, type ChatMessage,
} from "./services.js";
import {
  ctxCodec, decisionCodec, deltaCodec, metaCodec, msgCodec, queuedCodec, stateCodec, turnCodec,
  type Chunk, type Ctx, type Decision, type Meta, type Msg, type ModelName, type Queued, type StateView,
  type ToolCall, type Turn,
} from "./types.js";

/** Messages per history chunk; history is stored page by page. */
export const CHUNK_SIZE = 50;
/** The model sees a summary plus at most this many recent messages before compaction. */
export const COMPACT_AT = 40;
export const KEEP_RECENT = 12;
const MAX_TOOL_ROUNDS = 8;
const MAX_TOOL_TEXT = 4000;

// ---- durable state -------------------------------------------------------
export const history = new AttributeMap<Chunk>("history", msgCodec); // "current" + immutable "c<N>"
export const meta = new Attribute<Meta>("history-meta", metaCodec);
export const modelContext = new Attribute<Ctx>("model-context", ctxCodec);
export const turnState = new Attribute<Turn>("turn", turnCodec);
export const modelPref = new Attribute<string>("model-pref", stringCodec);
export const inbox = new Channel("inbox", queuedCodec);
export const approvals = new Channel("approvals", decisionCodec);
export const answerStream = new Stream("answer", deltaCodec, 4 << 20);

const TURN_LOCK = [turnState.lock()];
const CURRENT = [history.load("current")];

export function archiveKey(index: number): string { return `c${index}`; }

// ---- helpers ---------------------------------------------------------------
function getMeta(c: Context): Meta { return meta.get(c) ?? { nextSeq: 1, archivedChunks: 0 }; }
function getCtx(c: Context): Ctx { return modelContext.get(c) ?? { summary: "", summarizedThrough: 0, recent: [] }; }
function getTurn(c: Context): Turn | undefined { return turnState.get(c); }

/** Appends to the full history (chunked) and to the model's recent window, atomically with the caller's commit. */
function append(c: Context, m: Omit<Msg, "seq" | "at">): Msg {
  const mt = getMeta(c);
  const msg: Msg = { ...m, seq: mt.nextSeq, at: Date.now() };
  const cur = history.get(c, "current") ?? { messages: [] };
  const messages = [...cur.messages, msg];
  if (messages.length >= CHUNK_SIZE) {
    history.set(c, archiveKey(mt.archivedChunks), { messages });
    history.set(c, "current", { messages: [] });
    meta.set(c, { nextSeq: mt.nextSeq + 1, archivedChunks: mt.archivedChunks + 1 });
  } else {
    history.set(c, "current", { messages });
    meta.set(c, { nextSeq: mt.nextSeq + 1, archivedChunks: mt.archivedChunks });
  }
  const mc = getCtx(c);
  modelContext.set(c, { ...mc, recent: [...mc.recent, msg] });
  return msg;
}

function closeTurn(c: Context, t: Turn): void {
  turnState.set(c, { ...t, active: false, pending: undefined, inFlight: undefined });
}
function trunc(s: string): string { return s.length > MAX_TOOL_TEXT ? s.slice(0, MAX_TOOL_TEXT) + "…[truncated]" : s; }
function stale(t: Turn | undefined, turnId: number): t is undefined {
  return !t || !t.active || t.turnId !== turnId || t.stopRequested;
}
const toIdle = (employee: string) => goTo(AwaitMessage, employee);

function toChat(m: Msg): ChatMessage {
  if (m.role === "assistant" && m.toolCall) {
    return {
      role: "assistant", content: m.content,
      tool_calls: [{ id: m.toolCall.id, type: "function", function: { name: m.toolCall.name, arguments: m.toolCall.arguments } }],
    };
  }
  if (m.role === "tool") return { role: "tool", content: m.content ?? "", tool_call_id: m.toolCallId };
  return { role: m.role, content: m.content ?? "" };
}
function modelInput(c: Context): ChatMessage[] {
  const mc = getCtx(c);
  const system = "You are a corporate travel assistant. Booking and cancelling need the employee's approval."
    + (mc.summary ? `\nSummary of the earlier conversation:\n${mc.summary}` : "");
  return [{ role: "system", content: system }, ...mc.recent.map(toChat)];
}

// ---- inputs ---------------------------------------------------------------
interface TurnRef { turnId: number }
interface ModelResult extends TurnRef { content: string; toolCall?: ToolCall }
interface ReadToolIn extends TurnRef { call: ToolCall }
interface ApprovalIn extends TurnRef { requestId: string }
interface WriteToolIn extends TurnRef { requestId: string; call: ToolCall; employee: string }
interface ToolOut extends TurnRef { toolCallId: string; content: string; write: boolean; requestId?: string }
interface SummaryOut extends TurnRef { cutSeq: number; summary: string }

function jsonCodecOf<T>() { return jsonCodec<T>(); }

// dex:group group-id:wait group-label:"Wait for employee"
// dex:explanation text:"Takes the next queued employee message, in order, and starts an answer."
class AwaitMessage implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitMessage"; }
  public getStepOptions(): StepOptions {
    return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT };
  }
  public waitFor(_c: Context, _e: string) { return Wait.until(inbox.forOne()); }
  public execute(c: Context, employee: string): StepDecision {
    const [q] = inbox.results(c);
    const user = append(c, { role: "user", content: q.text });
    const model = modelPref.get(c) === "careful" ? "careful" : "fast"; // copied now: a switch applies from the next answer
    turnState.set(c, { turnId: user.seq, active: true, model, employee, stopRequested: false, rounds: 0 });
    const mc = getCtx(c);
    if (compactionCut(mc) > 0) return goTo(Summarize, { turnId: user.seq });
    return goTo(CallModel, { turnId: user.seq });
  }
}

function compactionCut(mc: Ctx): number {
  if (mc.recent.length <= COMPACT_AT) return 0;
  for (let i = mc.recent.length - KEEP_RECENT; i >= 1; i--) if (mc.recent[i].role === "user") return i;
  return 0;
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Folds older messages into a summary so the model sees summary plus recent messages."
class Summarize implements Step<TurnRef> {
  public readonly inputCodec = jsonCodecOf<TurnRef>();
  public getStepType(): string { return "Summarize"; }
  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 3, totalDurationMs: 120_000 }, executeFailure: ExecuteFailure.proceedTo(new StepRef("CallModel")) };
  }
  public async execute(c: AsyncContext, input: TurnRef): Promise<StepDecision> {
    const mc = getCtx(c);
    const cut = compactionCut(mc);
    if (cut <= 0) return goTo(CallModel, input);
    const old = mc.recent.slice(0, cut);
    const prompt: ChatMessage[] = [
      { role: "system", content: mc.summary ? `Earlier summary:\n${mc.summary}` : "No earlier summary." },
      ...old.map(toChat),
      { role: "user", content: "Please summarize the conversation so far." },
    ];
    const r = await chat("fast", prompt, c.cancellationSignal);
    return goTo(CommitSummary, { turnId: input.turnId, cutSeq: mc.recent[cut].seq, summary: r.content });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Commits the summary and drops the summarized messages from the model window."
class CommitSummary implements Step<SummaryOut> {
  public readonly inputCodec = jsonCodecOf<SummaryOut>();
  public getStepType(): string { return "CommitSummary"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK }; }
  public execute(c: Context, s: SummaryOut): StepDecision {
    const t = getTurn(c);
    if (stale(t, s.turnId)) return deadEnd();
    const mc = getCtx(c);
    const recent = mc.recent.filter((m) => m.seq >= s.cutSeq);
    modelContext.set(c, { summary: s.summary, summarizedThrough: s.cutSeq - 1, recent });
    return goTo(CallModel, { turnId: s.turnId });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Calls the selected model and streams the answer as it is written."
class CallModel implements Step<TurnRef> {
  public readonly inputCodec = jsonCodecOf<TurnRef>();
  public getStepType(): string { return "CallModel"; }
  public getStepOptions(): StepOptions {
    return {
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 4, totalDurationMs: 5 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailTurn")),
    };
  }
  public async execute(c: AsyncContext, input: TurnRef): Promise<StepDecision> {
    const t = getTurn(c);
    if (stale(t, input.turnId)) return deadEnd();
    const reply = await chat(t.model, modelInput(c), c.cancellationSignal, (delta) =>
      answerStream.write(c, { turnId: input.turnId, attempt: c.attempt, delta }));
    return goTo(CommitModelResult, { turnId: input.turnId, content: reply.content, toolCall: reply.toolCall });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Gives up on a turn whose model call kept failing and tells the employee."
class FailTurn implements Step<TurnRef> {
  public readonly inputCodec = jsonCodecOf<TurnRef>();
  public getStepType(): string { return "FailTurn"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT }; }
  public execute(c: Context, input: TurnRef): StepDecision {
    const t = getTurn(c);
    if (!t || !t.active || t.turnId !== input.turnId) return deadEnd();
    if (t.stopRequested) return deadEnd(); // Resolve handles it
    append(c, { role: "assistant", content: "Sorry, I could not produce an answer. Please try again." });
    closeTurn(c, t);
    return toIdle(t.employee);
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Saves the model's answer, or asks the employee to approve a booking or cancellation."
class CommitModelResult implements Step<ModelResult> {
  public readonly inputCodec = jsonCodecOf<ModelResult>();
  public getStepType(): string { return "CommitModelResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT }; }
  public execute(c: Context, r: ModelResult): StepDecision {
    const t = getTurn(c);
    if (stale(t, r.turnId)) return deadEnd();
    const call = r.toolCall;
    const known = call && (READ_TOOLS.has(call.name) || WRITE_TOOLS.has(call.name)) && t.rounds < MAX_TOOL_ROUNDS;
    if (!call || !known) {
      append(c, { role: "assistant", content: r.content });
      closeTurn(c, t);
      return toIdle(t.employee);
    }
    const am = append(c, { role: "assistant", content: r.content || null, toolCall: call });
    if (READ_TOOLS.has(call.name)) {
      turnState.set(c, { ...t, rounds: t.rounds + 1 });
      return goTo(RunReadTool, { turnId: t.turnId, call });
    }
    const requestId = String(am.seq); // unique, stable, bound to this exact request
    turnState.set(c, {
      ...t, rounds: t.rounds + 1,
      pending: { requestId, tool: call.name, args: call.arguments, toolCallId: call.id, decided: false },
    });
    return goTo(AwaitApproval, { turnId: t.turnId, requestId });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Runs a flight search or reads the travel policy."
class RunReadTool implements Step<ReadToolIn> {
  public readonly inputCodec = jsonCodecOf<ReadToolIn>();
  public getStepType(): string { return "RunReadTool"; }
  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 3, totalDurationMs: 60_000 }, executeFailure: ExecuteFailure.proceedTo(new StepRef("ReadToolFailed")) };
  }
  public async execute(c: AsyncContext, i: ReadToolIn): Promise<StepDecision> {
    const text = await runReadTool(i.call.name, i.call.arguments, c.cancellationSignal);
    return goTo(CommitToolResult, { turnId: i.turnId, toolCallId: i.call.id, content: trunc(text), write: false });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Records that a read-only tool failed so the model can answer."
class ReadToolFailed implements Step<ReadToolIn> {
  public readonly inputCodec = jsonCodecOf<ReadToolIn>();
  public getStepType(): string { return "ReadToolFailed"; }
  public execute(_c: Context, i: ReadToolIn): StepDecision {
    return goTo(CommitToolResult, { turnId: i.turnId, toolCallId: i.call.id, content: "The tool failed; no data available.", write: false });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Waits for the employee to approve or decline the exact pending booking or cancellation."
class AwaitApproval implements Step<ApprovalIn> {
  public readonly inputCodec = jsonCodecOf<ApprovalIn>();
  public getStepType(): string { return "AwaitApproval"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT }; }
  public waitFor(_c: Context, _i: ApprovalIn) { return Wait.until(approvals.forOne()); }
  public execute(c: Context, i: ApprovalIn): StepDecision {
    const t = getTurn(c);
    if (stale(t, i.turnId) || !t.pending) return deadEnd();
    const [d] = approvals.results(c);
    if (!d || d.requestId !== t.pending.requestId) return goTo(AwaitApproval, i); // stale decision for an older request: discard
    const p = t.pending;
    if (!d.approve) {
      append(c, { role: "tool", toolCallId: p.toolCallId, content: "The employee declined this request. Nothing was done." });
      turnState.set(c, { ...t, pending: undefined });
      return goTo(CallModel, { turnId: t.turnId });
    }
    turnState.set(c, { ...t, pending: undefined, inFlight: { requestId: p.requestId, tool: p.tool, toolCallId: p.toolCallId } });
    return goTo(RunWriteTool, {
      turnId: t.turnId, requestId: p.requestId, employee: t.employee,
      call: { id: p.toolCallId, name: p.tool, arguments: p.args },
    });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Books or cancels once, using a reference fixed by the approved request so repeats are one request."
class RunWriteTool implements Step<WriteToolIn> {
  public readonly inputCodec = jsonCodecOf<WriteToolIn>();
  public getStepType(): string { return "RunWriteTool"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000,
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 12, initialIntervalMs: 1000, maximumIntervalMs: 30_000, totalDurationMs: 30 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(new StepRef("WriteToolUnknown")),
    };
  }
  public async execute(c: AsyncContext, i: WriteToolIn): Promise<StepDecision> {
    // Not tied to Stop's cancellation on purpose: a started booking/cancellation finishes.
    const reference = `${c.flowId}:${i.requestId}`;
    let content: string;
    try {
      content = await runWriteTool(i.call.name, i.call.arguments, reference, i.requestId, i.employee, AbortSignal.timeout(60_000));
    } catch (e) {
      if (e instanceof PermanentToolError) content = `The request was rejected: ${e.message}`;
      else throw e; // timeouts etc.: Dex retries with the same reference
    }
    return goTo(CommitToolResult, { turnId: i.turnId, toolCallId: i.call.id, content: trunc(content), write: true, requestId: i.requestId });
  }
}

// dex:group group-id:approval group-label:"Approval"
// dex:explanation text:"Records an unknown outcome after retries ran out; the same reference can be checked later."
class WriteToolUnknown implements Step<WriteToolIn> {
  public readonly inputCodec = jsonCodecOf<WriteToolIn>();
  public getStepType(): string { return "WriteToolUnknown"; }
  public execute(c: Context, i: WriteToolIn): StepDecision {
    return goTo(CommitToolResult, {
      turnId: i.turnId, toolCallId: i.call.id, write: true, requestId: i.requestId,
      content: `The outcome is unknown (service did not confirm). Reference ${c.flowId}:${i.requestId}. Do not retry automatically.`,
    });
  }
}

// dex:group group-id:tools group-label:"Read-only tools"
// dex:explanation text:"Saves a tool result and lets the model continue, or finishes a stopped turn."
class CommitToolResult implements Step<ToolOut> {
  public readonly inputCodec = jsonCodecOf<ToolOut>();
  public getStepType(): string { return "CommitToolResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT }; }
  public execute(c: Context, o: ToolOut): StepDecision {
    const t = getTurn(c);
    if (!t || t.turnId !== o.turnId) return deadEnd();
    if (o.write) {
      // A started booking/cancellation always keeps its result, even after Stop.
      if (!t.inFlight || t.inFlight.requestId !== o.requestId) return deadEnd(); // already recorded
      append(c, { role: "tool", toolCallId: o.toolCallId, content: o.content });
      turnState.set(c, { ...t, inFlight: undefined });
      return t.stopRequested ? goTo(ResolveStoppedTurn, { turnId: t.turnId }) : goTo(CallModel, { turnId: t.turnId });
    }
    if (stale(t, o.turnId)) return deadEnd();
    append(c, { role: "tool", toolCallId: o.toolCallId, content: o.content });
    return goTo(CallModel, { turnId: t.turnId });
  }
}

// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Ends a stopped turn once no booking or cancellation is still running, then takes the next message."
class ResolveStoppedTurn implements Step<TurnRef> {
  public readonly inputCodec = jsonCodecOf<TurnRef>();
  public getStepType(): string { return "ResolveStoppedTurn"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: TURN_LOCK, executeLoadAttributeMapInstances: CURRENT }; }
  public execute(c: Context, i: TurnRef): StepDecision {
    const t = getTurn(c);
    if (!t || !t.active || t.turnId !== i.turnId) return deadEnd(); // another resolver already closed it
    if (t.inFlight) return deadEnd(); // CommitToolResult will resolve after the result is kept
    const last = getCtx(c).recent.at(-1);
    if (last?.role === "assistant" && last.toolCall) {
      append(c, { role: "tool", toolCallId: last.toolCall.id, content: "Not run: the employee pressed Stop." });
    }
    append(c, { role: "assistant", content: "[Answer stopped by the employee]" });
    closeTurn(c, t);
    return toIdle(t.employee);
  }
}


export class TravelAssistantFlow implements Flow<string> {
  private readonly awaitMessage = new AwaitMessage();
  private readonly steps: Step<any>[] = [
    new Summarize(), new CommitSummary(), new CallModel(), new FailTurn(), new CommitModelResult(),
    new RunReadTool(), new ReadToolFailed(), new AwaitApproval(), new RunWriteTool(), new WriteToolUnknown(),
    new CommitToolResult(), new ResolveStoppedTurn(),
  ];

  public getFlowType(): string { return "TravelAssistantFlow"; }
  public getSteps(): StepList<string> { return StepList.startStep(this.awaitMessage).otherSteps(...this.steps); }
  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [history, meta, modelContext, turnState, modelPref],
      channels: [inbox, approvals],
      streams: [answerStream],
    };
  }

  /** The employee sends a message; it is queued and answered in order. */
  @rpc({ inputCodec: queuedCodec, outputCodec: stringCodec })
  public sendMessage(c: Context, q: Queued): RPCResult<string> {
    inbox.publish(c, q);
    return { output: "queued" };
  }

  /** Switch model; applies from the next answer. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec })
  public setModel(c: Context, model: string): RPCResult<string> {
    if (model !== "fast" && model !== "careful") return { output: "invalid" };
    modelPref.set(c, model);
    return { output: model };
  }

  /** Approve or decline the exact pending request. */
  @rpc({ inputCodec: decisionCodec, outputCodec: stringCodec, isTransactional: true, lockAttributes: TURN_LOCK })
  public decide(c: Context, d: Decision): RPCResult<string> {
    const t = getTurn(c);
    const p = t?.pending;
    if (!t || !t.active || t.stopRequested || !p || p.requestId !== d.requestId) return { output: "no-such-pending-request" };
    if (p.decided) return { output: "already-decided" };
    turnState.set(c, { ...t, pending: { ...p, decided: true } });
    approvals.publish(c, d);
    return { output: d.approve ? "approved" : "declined" };
  }

  /** Stop the current answer now. A started booking/cancellation finishes and keeps its result. */
  @rpc({ outputCodec: stringCodec, isTransactional: true, lockAttributes: TURN_LOCK })
  public stopAnswer(c: Context): RPCResult<string> {
    const t = getTurn(c);
    if (!t || !t.active) return { output: "nothing-to-stop" };
    if (t.stopRequested) return { output: "already-stopping" };
    turnState.set(c, { ...t, stopRequested: true, pending: undefined });
    return {
      output: t.inFlight ? "stopped-booking-in-flight-will-finish" : "stopped",
      cancelingSteps: [Summarize, CallModel, RunReadTool, AwaitApproval],
      nextSteps: [StepMovement.of(ResolveStoppedTurn, { turnId: t.turnId })],
    };
  }

  /** Read-only snapshot for reloads: model, turn, pending approval, queued messages. */
  @rpc({ outputCodec: stateCodec, loadChannels: [inbox] })
  public getState(c: Context): RPCResult<StateView> {
    const mt = getMeta(c);
    return {
      output: {
        model: modelPref.get(c) === "careful" ? "careful" : "fast",
        nextSeq: mt.nextSeq, archivedChunks: mt.archivedChunks,
        summary: getCtx(c).summary,
        turn: getTurn(c),
        queued: inbox.pendingMessages(c).map((m) => m.value),
      },
    };
  }
}
