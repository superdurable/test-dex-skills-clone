import {
  ExecuteFailure, StepList, StepMovement, Wait, deadEnd, goTo, rpc,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import * as svc from "./services.js";
import {
  APPROVAL_TOOLS, INITIAL_CONVO, answer, approvals, convo, history, inbox, modelChoice, seqKey, summary, window,
  type ApprovalMessage, type Convo, type InboxMessage, type ModelName, type Msg, type PendingCall, type ToolCall,
} from "./types.js";

/** Messages kept verbatim for the model before older ones are folded into the summary. */
export const COMPACT_THRESHOLD = 40;
export const KEEP_RECENT = 10;
const MAX_ROUNDS = 8;
const MAX_TOOL_TEXT = 4000;

export interface StartInput { readonly employee: string }
interface TurnInput { readonly turnId: string }
interface CallInput extends TurnInput { readonly requestId: string }
interface ModelOut extends TurnInput { readonly content: string; readonly toolCall?: ToolCall }

const now = (): string => new Date().toISOString();
const state = (c: Context): Convo => convo.get(c) ?? INITIAL_CONVO;
const employeeOf = (c: Context): string => c.flowId.replace(/^travel-assistant-/, "");

/** Appends one message to the full history and to the model window, in the caller's commit. */
function append(c: Context, st: Convo, partial: Omit<Msg, "seq" | "at">): { st: Convo; msg: Msg } {
  const msg: Msg = { ...partial, seq: st.nextSeq, at: now() };
  history.set(c, seqKey(msg.seq), msg);
  if (msg.role !== "note" && msg.kind !== "error") window.set(c, [...(window.get(c) ?? []), msg]);
  return { st: { ...st, nextSeq: st.nextSeq + 1 }, msg };
}

function clip(text: string): string {
  return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}…[truncated]` : text;
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Waits for the next queued employee message and opens an answer."
class AwaitMessage implements Step<StartInput> {
  public getStepType(): string { return "AwaitMessage"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public waitFor(): Wait { return Wait.until(inbox.forOne()); }
  public execute(c: Context, input: StartInput): StepDecision {
    const [message] = inbox.results(c);
    if (!message) return goTo(AwaitMessage, input);
    let st = state(c);
    const model: ModelName = modelChoice.get(c) === "careful" ? "careful" : "fast";
    ({ st } = append(c, st, { role: "user", content: message.text }));
    const turnId = `t${st.nextSeq - 1}`;
    convo.set(c, { ...st, status: "running", turnId, round: 0, model, stopRequested: false, resolveScheduled: false, pendingCall: undefined });
    return goTo(CallModel, { turnId });
  }
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Calls the language model and streams the answer as it is written."
class CallModel implements Step<TurnInput> {
  public getStepType(): string { return "CallModel"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000,
      heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 3, initialIntervalMs: 1000 },
      executeFailure: ExecuteFailure.proceedTo(FailTurn),
    };
  }
  public async execute(c: AsyncContext, input: TurnInput): Promise<StepDecision> {
    const st = state(c);
    if (st.turnId !== input.turnId || st.status !== "running" || st.stopRequested) return deadEnd();
    const messages: svc.ChatMessage[] = [
      { role: "system", content: `You are a corporate travel assistant.${summary.get(c) ? ` Summary of earlier conversation: ${summary.get(c)}` : ""}` },
      ...(window.get(c) ?? []).map(toChat),
    ];
    const result = await svc.chat(st.model, messages, c.cancellationSignal, (delta) => answer.write(c, { turnId: input.turnId, attempt: c.attempt, delta }), true);
    answer.write(c, { turnId: input.turnId, attempt: c.attempt, done: true });
    return goTo(CommitModelResult, { turnId: input.turnId, content: result.content, toolCall: result.toolCall });
  }
}

function toChat(m: Msg): svc.ChatMessage {
  if (m.role === "assistant" && m.toolCall) {
    return { role: "assistant", content: m.content, tool_calls: [{ id: m.toolCall.id, type: "function", function: { name: m.toolCall.name, arguments: m.toolCall.args } }] };
  }
  if (m.role === "tool") return { role: "tool", content: m.content ?? "", tool_call_id: m.toolCallId ?? "" };
  return { role: m.role === "assistant" ? "assistant" : "user", content: m.content ?? "" };
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Saves the model's answer and routes a tool request to approval or to the tool."
class CommitModelResult implements Step<ModelOut> {
  public getStepType(): string { return "CommitModelResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public execute(c: Context, out: ModelOut): StepDecision {
    let st = state(c);
    if (st.turnId !== out.turnId || st.status !== "running" || st.stopRequested) return deadEnd();
    const tc = out.toolCall;
    const known = tc && ["search_flights", "read_travel_policy", "book_flight", "cancel_booking"].includes(tc.name);
    if (!tc || !known || st.round >= MAX_ROUNDS) {
      ({ st } = append(c, st, { role: "assistant", content: out.content || "(no answer)" }));
      convo.set(c, { ...st, status: "idle", pendingCall: undefined });
      return goTo(Compact, { employee: employeeOf(c) });
    }
    let msg: Msg;
    ({ st, msg } = append(c, st, { role: "assistant", content: out.content || null, toolCall: tc }));
    const requestId = `${c.flowId}:req-${msg.seq}`;
    const needsApproval = APPROVAL_TOOLS.includes(tc.name);
    const pendingCall: PendingCall = { requestId, toolCall: tc, phase: needsApproval ? "awaiting_approval" : "running_read" };
    convo.set(c, { ...st, pendingCall });
    return goTo(needsApproval ? AwaitApproval : RunReadTool, { turnId: out.turnId, requestId });
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Runs a read-only tool (flight search or travel policy)."
class RunReadTool implements Step<CallInput> {
  public getStepType(): string { return "RunReadTool"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 30_000, executeRetry: { maximumAttempts: 3, initialIntervalMs: 1000 }, executeFailure: ExecuteFailure.proceedTo(CommitToolFailure) };
  }
  public async execute(c: AsyncContext, input: CallInput): Promise<StepDecision> {
    const st = state(c);
    const call = st.pendingCall;
    if (st.turnId !== input.turnId || st.stopRequested || call?.requestId !== input.requestId) return deadEnd();
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(call.toolCall.args); } catch { /* validated below by the service */ }
    try {
      const result = call.toolCall.name === "search_flights" ? await svc.searchFlights(args, c.cancellationSignal) : await svc.readPolicy(args, c.cancellationSignal);
      return goTo(CommitToolResult, { ...input, content: clip(JSON.stringify(result)) });
    } catch (e) {
      if (e instanceof svc.ServiceError && e.definite) return goTo(CommitToolResult, { ...input, content: `Tool error: ${e.message}` });
      throw e;
    }
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Waits for the employee to approve or decline the exact booking or cancellation."
class AwaitApproval implements Step<CallInput> {
  public getStepType(): string { return "AwaitApproval"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public waitFor(): Wait { return Wait.until(approvals.forOne()); }
  public execute(c: Context, input: CallInput): StepDecision {
    const [message] = approvals.results(c);
    let st = state(c);
    const call = st.pendingCall;
    if (st.turnId !== input.turnId || st.stopRequested || call?.requestId !== input.requestId || call.phase !== "awaiting_approval") return deadEnd();
    if (!message || message.requestId !== input.requestId) return goTo(AwaitApproval, input); // stale decision for another request
    if (message.approve) {
      // Admitted: from this commit on the call counts as started and is not canceled by Stop.
      convo.set(c, { ...st, pendingCall: { ...call, phase: "admitted", decision: "approved" } });
      return goTo(RunBookingTool, input);
    }
    ({ st } = append(c, st, { role: "tool", toolCallId: call.toolCall.id, content: "The employee declined this request. Nothing was done." }));
    convo.set(c, { ...st, round: st.round + 1, pendingCall: undefined });
    return goTo(CallModel, { turnId: input.turnId });
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Books or cancels once, using the request id as the booking-service reference."
class RunBookingTool implements Step<CallInput> {
  public getStepType(): string { return "RunBookingTool"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 30_000,
      executeRetry: { maximumAttempts: 8, initialIntervalMs: 1000, maximumIntervalMs: 8_000 },
      executeFailure: ExecuteFailure.proceedTo(CommitToolFailure),
    };
  }
  public async execute(c: AsyncContext, input: CallInput): Promise<StepDecision> {
    const call = state(c).pendingCall;
    if (call?.requestId !== input.requestId || call.phase !== "admitted") return deadEnd();
    const args = JSON.parse(call.toolCall.args) as Record<string, unknown>;
    // Not tied to the cancellation signal: an approved action that started is allowed to finish.
    const never = new AbortController().signal;
    try {
      const run = call.toolCall.name === "book_flight" ? svc.bookFlight : svc.cancelBooking;
      const result = await run(input.requestId, employeeOf(c), args, never);
      return goTo(CommitToolResult, { ...input, content: JSON.stringify(result) });
    } catch (e) {
      // The reference makes every repeat one request. A definite rejection is final; anything else retries.
      if (e instanceof svc.ServiceError && e.definite) return goTo(CommitToolResult, { ...input, content: `Request rejected, nothing was changed: ${e.message}` });
      throw e;
    }
  }
}

interface ToolOut extends CallInput { readonly content?: string }

function commitTool(c: Context, out: ToolOut, content: string): StepDecision {
  let st = state(c);
  const call = st.pendingCall;
  if (st.turnId !== out.turnId || call?.requestId !== out.requestId) return deadEnd();
  if (st.stopRequested && st.resolveScheduled) return deadEnd(); // ResolveStopped records the call as not run
  ({ st } = append(c, st, { role: "tool", toolCallId: call.toolCall.id, content }));
  if (st.stopRequested) {
    convo.set(c, { ...st, pendingCall: undefined });
    return goTo(ResolveStopped, { turnId: out.turnId });
  }
  convo.set(c, { ...st, round: st.round + 1, pendingCall: undefined });
  return goTo(CallModel, { turnId: out.turnId });
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Saves the tool result, then returns to the model or to the stopped answer."
class CommitToolResult implements Step<ToolOut> {
  public getStepType(): string { return "CommitToolResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public execute(c: Context, out: ToolOut): StepDecision { return commitTool(c, out, out.content ?? ""); }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Records that a tool call did not return a result, without claiming it did not run."
class CommitToolFailure implements Step<ToolOut> {
  public getStepType(): string { return "CommitToolFailure"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public execute(c: Context, out: ToolOut): StepDecision {
    const name = state(c).pendingCall?.toolCall.name ?? "tool";
    const write = APPROVAL_TOOLS.includes(name);
    return commitTool(c, out, write
      ? `The ${name} request did not return a confirmation, so its outcome is unknown. It was sent once with reference ${out.requestId}; do not repeat it, ask the employee to check.`
      : `The ${name} tool failed and returned nothing.`);
  }
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Ends an answer the model could not produce, with an error note in history."
class FailTurn implements Step<TurnInput> {
  public getStepType(): string { return "FailTurn"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public execute(c: Context, input: TurnInput): StepDecision {
    let st = state(c);
    if (st.turnId !== input.turnId || st.status !== "running" || st.stopRequested) return deadEnd();
    ({ st } = append(c, st, { role: "assistant", kind: "error", content: "Sorry, I could not produce an answer. Please send your message again." }));
    convo.set(c, { ...st, status: "idle", pendingCall: undefined });
    return goTo(Compact, { employee: employeeOf(c) });
  }
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Settles a stopped answer: keeps what was saved, marks unrun calls, and moves on."
class ResolveStopped implements Step<TurnInput> {
  public getStepType(): string { return "ResolveStopped"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: [convo.lock()] }; }
  public execute(c: Context, input: TurnInput): StepDecision {
    let st = state(c);
    if (st.turnId !== input.turnId || st.status !== "running" || !st.stopRequested) return deadEnd();
    if (st.pendingCall) {
      ({ st } = append(c, st, { role: "tool", toolCallId: st.pendingCall.toolCall.id, content: "Not run: the employee stopped this answer." }));
    }
    ({ st } = append(c, st, { role: "note", kind: "stopped", content: "Answer stopped by the employee." }));
    convo.set(c, { ...st, status: "idle", stopRequested: false, resolveScheduled: false, pendingCall: undefined });
    return goTo(Compact, { employee: employeeOf(c) });
  }
}

// dex:group group-id:turn group-label:"Conversation"
// dex:explanation text:"Folds older messages into a summary so the model gets summary plus recent messages."
class Compact implements Step<StartInput> {
  public getStepType(): string { return "Compact"; }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, executeRetry: { maximumAttempts: 3, initialIntervalMs: 1000 }, executeFailure: ExecuteFailure.proceedTo(AwaitMessage) };
  }
  public async execute(c: AsyncContext, input: StartInput): Promise<StepDecision> {
    const win = window.get(c) ?? [];
    if (win.length <= COMPACT_THRESHOLD) return goTo(AwaitMessage, input);
    let cut = win.length - KEEP_RECENT;
    while (cut < win.length && win[cut].role === "tool") cut++; // never start the window on a tool result
    const old = win.slice(0, cut);
    const text = old.map((m) => `${m.role}: ${m.content ?? JSON.stringify(m.toolCall)}`).join("\n");
    const prior = summary.get(c);
    const result = await svc.chat(state(c).model, [{ role: "user", content: `summarize the conversation.\n${prior ? `Earlier summary: ${prior}\n` : ""}${text}` }], c.cancellationSignal, () => undefined, false);
    // One commit: the summary that covers the dropped messages and the shortened window (full history stays in `history`).
    summary.set(c, result.content);
    window.set(c, win.slice(cut));
    return goTo(AwaitMessage, input);
  }
}

export class TravelAssistantFlow implements Flow<StartInput> {
  private readonly awaitMessage = new AwaitMessage();
  private readonly callModel = new CallModel();
  private readonly commitModelResult = new CommitModelResult();
  private readonly runReadTool = new RunReadTool();
  private readonly awaitApproval = new AwaitApproval();
  private readonly runBookingTool = new RunBookingTool();
  private readonly commitToolResult = new CommitToolResult();
  private readonly commitToolFailure = new CommitToolFailure();
  private readonly failTurn = new FailTurn();
  private readonly resolveStopped = new ResolveStopped();
  private readonly compact = new Compact();

  public getFlowType(): string { return "TravelAssistantFlow"; }

  public getSteps(): StepList<StartInput> {
    return StepList.startStep(this.awaitMessage).otherSteps(
      this.callModel, this.commitModelResult, this.runReadTool, this.awaitApproval, this.runBookingTool,
      this.commitToolResult, this.commitToolFailure, this.failTurn, this.resolveStopped, this.compact,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [convo, window, summary, modelChoice, history], channels: [inbox, approvals], streams: [answer] };
  }

  /** Queues an employee message. The controller passes the message id as the RPC request id, so a repeat is one message. */
  @rpc({})
  public sendMessage(c: Context, input: InboxMessage): RPCResult<{ queued: boolean; reason?: string }> {
    if (!input.text?.trim()) return { output: { queued: false, reason: "empty message" } };
    if (inbox.size(c) >= 900) return { output: { queued: false, reason: "too many waiting messages" } };
    inbox.publish(c, input);
    return { output: { queued: true } };
  }

  /** Approve or decline the one pending request, identified by its request id. */
  @rpc({ lockAttributes: [convo.lock()] })
  public decideApproval(c: Context, input: ApprovalMessage): RPCResult<{ accepted: boolean; reason?: string }> {
    const st = state(c);
    const call = st.pendingCall;
    if (!call || call.requestId !== input.requestId) return { output: { accepted: false, reason: "no such pending request" } };
    if (call.phase !== "awaiting_approval" || call.decision || st.stopRequested) return { output: { accepted: false, reason: "already decided or stopped" } };
    convo.set(c, { ...st, pendingCall: { ...call, decision: input.approve ? "approved" : "declined" } });
    approvals.publish(c, { requestId: input.requestId, approve: input.approve });
    return { output: { accepted: true } };
  }

  /** Ends the current answer now. A booking or cancellation already admitted finishes and keeps its result. */
  @rpc({ lockAttributes: [convo.lock()] })
  public stopAnswer(c: Context): RPCResult<{ stopped: boolean; turnId?: string }> {
    const st = state(c);
    if (st.status !== "running" || st.stopRequested) return { output: { stopped: false } };
    const inFlight = st.pendingCall?.phase === "admitted";
    convo.set(c, { ...st, stopRequested: true, resolveScheduled: !inFlight });
    return {
      output: { stopped: true, turnId: st.turnId },
      cancelingSteps: [CallModel, AwaitApproval, RunReadTool],
      nextSteps: inFlight ? [] : [StepMovement.of(ResolveStopped, { turnId: st.turnId })],
    };
  }

  /** Applies from the next answer: the value is copied into the conversation when an answer starts. */
  @rpc({})
  public setModel(c: Context, input: { model: string }): RPCResult<{ model: string }> {
    if (input.model !== "fast" && input.model !== "careful") throw new Error("model must be fast or careful");
    modelChoice.set(c, input.model);
    return { output: { model: input.model } };
  }

  /** Everything a reloaded screen needs besides history pages. */
  @rpc({ loadChannels: [inbox] })
  public getSnapshot(c: Context): RPCResult<Snapshot> {
    const st = state(c);
    const call = st.pendingCall;
    return {
      output: {
        status: st.status,
        turnId: st.turnId,
        stopRequested: st.stopRequested,
        nextSeq: st.nextSeq,
        selectedModel: modelChoice.get(c) === "careful" ? "careful" : "fast",
        answeringModel: st.model,
        summary: summary.get(c) ?? "",
        pendingApproval: call && call.phase === "awaiting_approval" ? { requestId: call.requestId, tool: call.toolCall.name, args: safeParse(call.toolCall.args), decision: call.decision } : undefined,
        queued: inbox.pendingMessages(c).map((m) => ({ messageId: m.messageId, id: m.value.id, text: m.value.text, sentAt: m.value.sentAt })),
      },
    };
  }
}

export interface Snapshot {
  status: "idle" | "running";
  turnId: string;
  stopRequested: boolean;
  nextSeq: number;
  selectedModel: ModelName;
  answeringModel: ModelName;
  summary: string;
  pendingApproval?: { requestId: string; tool: string; args: unknown; decision?: string };
  queued: { messageId: string; id: string; text: string; sentAt: string }[];
}
function safeParse(s: string): unknown { try { return JSON.parse(s); } catch { return s; } }
