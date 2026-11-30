import {
  Attribute, AttributeMap, Channel, ChannelMap, Stream, StepList, StepRef, StepMovement, Wait,
  booleanCodec, deadEnd, declareRPCMethod, goTo, stringCodec, ExecuteFailure,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  MUTATING_TOOLS, READ_TOOLS, msgKey, passthrough,
  type AnswerDelta, type ApprovalDecision, type CallRef, type Inbound, type Meta, type ModelName,
  type ModelResult, type Msg, type PendingApproval, type ToolOutcome, type ToolRequest, type Turn,
} from "./model.js";
import { chat, mutate, readPolicy, searchFlights, type ChatMessage } from "./services.js";

// ---------- durable state ----------
export const meta = new Attribute<Meta>("meta", passthrough<Meta>("Meta"));
/** The newest messages only: this, plus `meta.summary`, is all the model sees. */
export const recent = new Attribute<Msg[]>("recent", passthrough<Msg[]>("RecentMessages"));
/** The whole history, one instance per message, never deleted. Read page by page by sequence. */
export const messages = new AttributeMap<Msg>("messages", passthrough<Msg>("Message"));
export const turn = new Attribute<Turn>("turn", passthrough<Turn>("Turn"));
export const modelChoice = new Attribute<string>("model-choice", stringCodec);
export const inbox = new Channel<Inbound>("inbox", passthrough<Inbound>("Inbound"));
export const approvals = new Channel<ApprovalDecision>("approvals", passthrough<ApprovalDecision>("ApprovalDecision"));
export const answer = new Stream<AnswerDelta>("answer", passthrough<AnswerDelta>("AnswerDelta"), 4 << 20);

const MAX_RECENT = 24; // compact when the recent window grows past this
const KEEP_RECENT = 8; // and keep about this many
const MAX_ITERATIONS = 8; // model calls per answer

const stepRef = (name: string) => new StepRef(name);
const lockTurn = [turn.lock()];

// ---------- helpers ----------
class Ledger {
  meta: Meta;
  recent: Msg[];
  constructor(private readonly context: Context) {
    this.meta = meta.get(context) ?? { nextSeq: 0, summary: "", summarizedThrough: -1 };
    this.recent = [...(recent.get(context) ?? [])];
  }
  append(m: Omit<Msg, "seq" | "at"> & { at?: string }): Msg {
    const full: Msg = { ...m, seq: this.meta.nextSeq, at: m.at ?? new Date().toISOString() };
    this.meta = { ...this.meta, nextSeq: this.meta.nextSeq + 1 };
    this.recent.push(full);
    messages.set(this.context, msgKey(full.seq), full);
    return full;
  }
  save(): void {
    meta.set(this.context, this.meta);
    recent.set(this.context, this.recent);
  }
}

function toChat(m: Meta, window: readonly Msg[]): ChatMessage[] {
  const out: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a corporate travel assistant. Use the tools to search flights and read the travel policy. " +
        "Booking or cancelling needs the employee's approval, which the system asks for." +
        (m.summary ? `\nSummary of the earlier conversation: ${m.summary}` : ""),
    },
  ];
  for (const x of window) {
    if (x.role === "user") out.push({ role: "user", content: x.content });
    else if (x.role === "tool") out.push({ role: "tool", content: x.content, tool_call_id: x.toolCallId ?? "" });
    else
      out.push({
        role: "assistant",
        content: x.content || null,
        ...(x.toolCalls?.length
          ? { tool_calls: x.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) }
          : {}),
      });
  }
  return out;
}

function parseArgs(text: string): Record<string, string> {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) : {};
  } catch {
    return {};
  }
}

/** Ends the current answer: the turn goes idle. */
function idle(t: Turn): Turn {
  const { pendingApproval: _drop, ...rest } = t;
  return { ...rest, status: "idle", phase: "idle" };
}

// ---------- steps ----------
// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Waits for the next queued employee message and starts an answer for it."
class AwaitMessage implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitMessage"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public waitFor(_c: Context, _employee: string): Wait { return Wait.until(inbox.forOne()); }
  public execute(context: Context, employee: string): StepDecision {
    const [message] = inbox.results(context);
    if (!message) return goTo(stepRef("AwaitMessage"), employee);
    const ledger = new Ledger(context);
    const turnId = `t${ledger.meta.nextSeq}`;
    ledger.append({ role: "user", content: message.text, turnId, at: message.sentAt });
    ledger.save();
    const model = (modelChoice.get(context) === "careful" ? "careful" : "fast") as ModelName; // applies from this answer on
    turn.set(context, { turnId, employee, model, status: "active", phase: "model", iteration: 0, stopRequested: false });
    return goTo(stepRef("CallModel"), { turnId, iteration: 0 } satisfies CallRef);
  }
}

// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Calls the language model and streams the answer as it is written; Stop cancels it."
class CallModel implements Step<CallRef> {
  public readonly inputCodec = passthrough<CallRef>("CallRef");
  public getStepType(): string { return "CallModel"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 180_000,
      heartbeatTimeoutMs: 180_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 600_000 },
      executeFailure: ExecuteFailure.proceedTo(stepRef("FailTurn")),
    };
  }
  public async execute(context: AsyncContext, input: CallRef): Promise<StepDecision> {
    const t = turn.get(context);
    if (!t || t.turnId !== input.turnId || t.stopRequested) return deadEnd();
    const m = meta.get(context) ?? { nextSeq: 0, summary: "", summarizedThrough: -1 };
    const window = recent.get(context) ?? [];
    const result = await chat(t.model, toChat(m, window), context.cancellationSignal, (delta) =>
      answer.write(context, { turnId: input.turnId, iteration: input.iteration, attempt: context.attempt, delta }),
    );
    return goTo(stepRef("CommitModelResult"), {
      ...input,
      content: result.content,
      ...(result.toolCall ? { toolName: result.toolCall.name, toolArguments: result.toolCall.arguments } : {}),
    } satisfies ModelResult);
  }
}

// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Saves the model's answer and routes to a tool, an approval, or the end of the answer."
class CommitModelResult implements Step<ModelResult> {
  public readonly inputCodec = passthrough<ModelResult>("ModelResult");
  public getStepType(): string { return "CommitModelResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public execute(context: Context, r: ModelResult): StepDecision {
    const t = turn.get(context);
    if (!t || t.turnId !== r.turnId || t.status !== "active" || t.stopRequested || t.iteration !== r.iteration || t.phase !== "model") {
      return deadEnd(); // stopped: the Resolve step owns the end of this answer
    }
    const ledger = new Ledger(context);
    const callId = `call-${r.turnId}-${r.iteration}`;
    const hasTool = !!r.toolName;
    ledger.append({
      role: "assistant", content: r.content, turnId: r.turnId,
      ...(hasTool ? { toolCalls: [{ id: callId, name: r.toolName!, arguments: r.toolArguments ?? "{}" }] } : {}),
    });
    ledger.save();
    if (!hasTool || r.iteration >= MAX_ITERATIONS) {
      turn.set(context, idle(t));
      return goTo(stepRef("Compact"), t.employee);
    }
    const request: ToolRequest = { turnId: r.turnId, iteration: r.iteration, callId, name: r.toolName!, arguments: r.toolArguments ?? "{}", employee: t.employee };
    if ((MUTATING_TOOLS as readonly string[]).includes(r.toolName!)) {
      const pending: PendingApproval = { callId, tool: r.toolName as PendingApproval["tool"], arguments: parseArgs(request.arguments), decided: false };
      turn.set(context, { ...t, phase: "approval", pendingApproval: pending });
      return goTo(stepRef("AwaitApproval"), request);
    }
    turn.set(context, { ...t, phase: "readtool" });
    return goTo(stepRef("RunReadTool"), request);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Runs a read-only tool (flight search or travel policy); safe to repeat."
class RunReadTool implements Step<ToolRequest> {
  public readonly inputCodec = passthrough<ToolRequest>("ToolRequest");
  public getStepType(): string { return "RunReadTool"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 4, totalDurationMs: 300_000 },
      executeFailure: ExecuteFailure.proceedTo(stepRef("ReadToolFailed")),
    };
  }
  public async execute(context: Context, r: ToolRequest): Promise<StepDecision> {
    const args = parseArgs(r.arguments);
    let body: unknown;
    if (r.name === "search_flights") body = await searchFlights(args, context.cancellationSignal);
    else if (r.name === "read_travel_policy") body = await readPolicy(args, context.cancellationSignal);
    else body = { error: `unknown tool ${r.name}` };
    return goTo(stepRef("CommitToolResult"), {
      turnId: r.turnId, iteration: r.iteration, callId: r.callId, name: r.name, content: JSON.stringify(body), mutation: false,
    } satisfies ToolOutcome);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Turns an exhausted read-only tool into an error result the model can explain."
class ReadToolFailed implements Step<ToolRequest> {
  public readonly inputCodec = passthrough<ToolRequest>("ToolRequest");
  public getStepType(): string { return "ReadToolFailed"; }
  public execute(context: Context, r: ToolRequest): StepDecision {
    return goTo(stepRef("CommitToolResult"), {
      turnId: r.turnId, iteration: r.iteration, callId: r.callId, name: r.name, mutation: false,
      content: JSON.stringify({ error: "tool unavailable", detail: context.recoveryError?.detail ?? "" }),
    } satisfies ToolOutcome);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Waits for the employee's approval of the exact booking or cancellation request."
class AwaitApproval implements Step<ToolRequest> {
  public readonly inputCodec = passthrough<ToolRequest>("ToolRequest");
  public getStepType(): string { return "AwaitApproval"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public waitFor(_c: Context, _r: ToolRequest): Wait { return Wait.until(approvals.forOne()); }
  public execute(context: Context, r: ToolRequest): StepDecision {
    const t = turn.get(context);
    const [decision] = approvals.results(context);
    if (!t || t.turnId !== r.turnId || t.stopRequested || !decision || decision.callId !== r.callId) {
      return goTo(stepRef("AwaitApproval"), r); // stale or foreign decision: keep waiting
    }
    if (decision.approved) {
      turn.set(context, { ...t, phase: "mutation", pendingApproval: t.pendingApproval ? { ...t.pendingApproval, decided: true } : undefined });
      return goTo(stepRef("ExecuteMutation"), r);
    }
    const ledger = new Ledger(context);
    ledger.append({ role: "tool", content: JSON.stringify({ status: "denied_by_employee" }), turnId: r.turnId, toolCallId: r.callId });
    ledger.save();
    const { pendingApproval: _p, ...rest } = t;
    turn.set(context, { ...rest, phase: "model", iteration: r.iteration + 1 });
    return goTo(stepRef("CallModel"), { turnId: r.turnId, iteration: r.iteration + 1 } satisfies CallRef);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Books or cancels once, keyed by the approved request's reference; never cancelled by Stop."
class ExecuteMutation implements Step<ToolRequest> {
  public readonly inputCodec = passthrough<ToolRequest>("ToolRequest");
  public getStepType(): string { return "ExecuteMutation"; }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 8, totalDurationMs: 600_000 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(stepRef("MutationOutcomeUnknown")),
    };
  }
  public async execute(context: Context, r: ToolRequest): Promise<StepDecision> {
    const args = parseArgs(r.arguments);
    // The reference is fixed by the approved request, so every retry, replay, or late attempt is the same request.
    const reference = `${context.flowId}:${r.callId}`;
    const common = { reference, request_id: r.callId, employee: r.employee };
    const result =
      r.name === "book_flight"
        ? await mutate("/booking/bookings", { ...common, flight_number: args.flight_number, date: args.date }, context.cancellationSignal)
        : await mutate("/booking/cancellations", { ...common, booking_number: args.booking_number }, context.cancellationSignal);
    const content = result.ok ? JSON.stringify(result.body) : JSON.stringify({ error: "rejected", status: result.status, detail: result.body });
    return goTo(stepRef("CommitToolResult"), {
      turnId: r.turnId, iteration: r.iteration, callId: r.callId, name: r.name, content, mutation: true,
    } satisfies ToolOutcome);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Records that a booking or cancellation may have been applied but could not be confirmed."
class MutationOutcomeUnknown implements Step<ToolRequest> {
  public readonly inputCodec = passthrough<ToolRequest>("ToolRequest");
  public getStepType(): string { return "MutationOutcomeUnknown"; }
  public execute(context: Context, r: ToolRequest): StepDecision {
    return goTo(stepRef("CommitToolResult"), {
      turnId: r.turnId, iteration: r.iteration, callId: r.callId, name: r.name, mutation: true,
      content: JSON.stringify({
        status: "outcome_unknown",
        note: "The booking service did not confirm. The request may have been applied. Reference: " + `${context.flowId}:${r.callId}`,
        detail: context.recoveryError?.detail ?? "",
      }),
    } satisfies ToolOutcome);
  }
}

// dex:group group-id:tools group-label:"Tools"
// dex:explanation text:"Saves a tool result, then lets the model continue, or ends the answer if Stop was pressed."
class CommitToolResult implements Step<ToolOutcome> {
  public readonly inputCodec = passthrough<ToolOutcome>("ToolOutcome");
  public getStepType(): string { return "CommitToolResult"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public execute(context: Context, o: ToolOutcome): StepDecision {
    const t = turn.get(context);
    if (!t || t.turnId !== o.turnId || t.status !== "active") return deadEnd();
    if (t.stopRequested && !o.mutation) return deadEnd(); // read result of a stopped answer: dropped, Resolve owns the end
    const ledger = new Ledger(context);
    ledger.append({ role: "tool", content: o.content, turnId: o.turnId, toolCallId: o.callId }); // a charge/credit result is always kept
    ledger.save();
    if (t.stopRequested) return goTo(stepRef("Resolve"), { turnId: o.turnId });
    const { pendingApproval: _p, ...rest } = t;
    turn.set(context, { ...rest, phase: "model", iteration: o.iteration + 1 });
    return goTo(stepRef("CallModel"), { turnId: o.turnId, iteration: o.iteration + 1 } satisfies CallRef);
  }
}

// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Ends an answer the employee stopped: closes open tool calls and records the stop."
class Resolve implements Step<{ turnId: string }> {
  public readonly inputCodec = passthrough<{ turnId: string }>("ResolveInput");
  public getStepType(): string { return "Resolve"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public execute(context: Context, input: { turnId: string }): StepDecision {
    const t = turn.get(context);
    if (!t || t.turnId !== input.turnId || t.status !== "active") return deadEnd();
    const ledger = new Ledger(context);
    const last = ledger.recent[ledger.recent.length - 1];
    if (last?.role === "assistant" && last.toolCalls?.length) {
      for (const c of last.toolCalls) {
        ledger.append({ role: "tool", content: JSON.stringify({ status: "cancelled_by_stop" }), turnId: t.turnId, toolCallId: c.id });
      }
    }
    ledger.append({ role: "assistant", content: "[Stopped]", turnId: t.turnId, kind: "stopped" });
    ledger.save();
    turn.set(context, idle(t));
    return goTo(stepRef("Compact"), t.employee);
  }
}

// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Turns a model failure into a short apology and ends the answer."
class FailTurn implements Step<CallRef> {
  public readonly inputCodec = passthrough<CallRef>("CallRef");
  public getStepType(): string { return "FailTurn"; }
  public getStepOptions(): StepOptions { return { executeLockAttributes: lockTurn }; }
  public execute(context: Context, input: CallRef): StepDecision {
    const t = turn.get(context);
    if (!t || t.turnId !== input.turnId || t.status !== "active" || t.stopRequested) return deadEnd();
    const ledger = new Ledger(context);
    const last = ledger.recent[ledger.recent.length - 1];
    if (last?.role === "assistant" && last.toolCalls?.length) {
      for (const c of last.toolCalls) ledger.append({ role: "tool", content: JSON.stringify({ status: "not_run" }), turnId: t.turnId, toolCallId: c.id });
    }
    ledger.append({ role: "assistant", content: "Sorry, I could not produce an answer. Please try again.", turnId: t.turnId });
    ledger.save();
    turn.set(context, idle(t));
    return goTo(stepRef("Compact"), t.employee);
  }
}

// dex:group group-id:chat group-label:"Conversation"
// dex:explanation text:"Between answers, folds old messages into the summary so the model gets summary plus recent messages."
class Compact implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "Compact"; }
  public getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 120_000, heartbeatTimeoutMs: 120_000 }; }
  public async execute(context: Context, employee: string): Promise<StepDecision> {
    const next = goTo(stepRef("AwaitMessage"), employee);
    const m = meta.get(context) ?? { nextSeq: 0, summary: "", summarizedThrough: -1 };
    const window = recent.get(context) ?? [];
    if (window.length <= MAX_RECENT) return next;
    // cut at a user message so the kept window never starts in the middle of a tool exchange
    let cut = -1;
    for (let i = window.length - KEEP_RECENT; i > 0; i--) if (window[i]!.role === "user") { cut = i; break; }
    if (cut <= 0) return next;
    const old = window.slice(0, cut);
    const transcript = old.map((x) => `${x.role}: ${x.content}`).join("\n");
    const prompt = `Please summarize this travel conversation, keeping bookings, booking numbers and preferences.\n` +
      (m.summary ? `Earlier summary: ${m.summary}\n` : "") + transcript;
    let summary = m.summary;
    try {
      const model = (turn.get(context)?.model ?? "fast") as ModelName;
      const r = await chat(model, [{ role: "user", content: prompt }], context.cancellationSignal, () => {}, false);
      summary = r.content || m.summary;
    } catch {
      return next; // keep everything; try again after the next answer
    }
    meta.set(context, { ...m, summary, summarizedThrough: old[old.length - 1]!.seq });
    recent.set(context, window.slice(cut));
    return next;
  }
}

// ---------- flow ----------
export class TravelAssistantFlow implements Flow<string> {
  private readonly awaitMessage = new AwaitMessage();
  private readonly callModel = new CallModel();
  private readonly commitModelResult = new CommitModelResult();
  private readonly runReadTool = new RunReadTool();
  private readonly readToolFailed = new ReadToolFailed();
  private readonly awaitApproval = new AwaitApproval();
  private readonly executeMutation = new ExecuteMutation();
  private readonly mutationOutcomeUnknown = new MutationOutcomeUnknown();
  private readonly commitToolResult = new CommitToolResult();
  private readonly resolve = new Resolve();
  private readonly failTurn = new FailTurn();
  private readonly compact = new Compact();

  public getFlowType(): string { return "TravelAssistantFlow"; }

  public getSteps(): StepList<string> {
    return StepList.startStep(this.awaitMessage).otherSteps(
      this.callModel, this.commitModelResult, this.runReadTool, this.readToolFailed, this.awaitApproval,
      this.executeMutation, this.mutationOutcomeUnknown, this.commitToolResult, this.resolve, this.failTurn, this.compact,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [meta, recent, messages, turn, modelChoice],
      channels: [inbox, approvals],
      streams: [answer],
    } as PersistenceSchema;
  }

  /** Queue an employee message. Safe to repeat with the same messageId (the Client sends it as the request ID). */
  public sendMessage(context: Context, input: Inbound): RPCResult<{ queued: boolean }> {
    inbox.publish(context, input);
    return { output: { queued: true } };
  }

  /** Messages the employee sent that have not been answered yet, oldest first. */
  public getQueuedMessages(context: Context): RPCResult<Inbound[]> {
    return { output: inbox.pendingMessages(context).map((x) => x.value) };
  }

  public setModel(context: Context, input: string): RPCResult<string> {
    if (input !== "fast" && input !== "careful") throw new Error(`unknown model ${input}`);
    modelChoice.set(context, input);
    return { output: input };
  }

  /** Approve or deny exactly the request with this callId. The first decision wins. */
  public decideApproval(context: Context, input: ApprovalDecision): RPCResult<{ accepted: boolean; reason?: string }> {
    const t = turn.get(context);
    const p = t?.pendingApproval;
    if (!t || !p || p.callId !== input.callId) return { output: { accepted: false, reason: "no such pending approval" } };
    if (p.decided || t.phase !== "approval" || t.stopRequested) return { output: { accepted: false, reason: "already decided or stopped" } };
    turn.set(context, { ...t, pendingApproval: { ...p, decided: true } });
    approvals.publish(context, { callId: input.callId, approved: input.approved === true });
    return { output: { accepted: true } };
  }

  /** Stop the current answer now. A booking or cancellation already approved is not interrupted. */
  public stopAnswer(context: Context, input: string): RPCResult<{ stopped: boolean; reason?: string }> {
    const t = turn.get(context);
    if (!t || t.status !== "active") return { output: { stopped: false, reason: "nothing is running" } };
    if (input && input !== t.turnId) return { output: { stopped: false, reason: "that answer is no longer running" } };
    if (t.stopRequested) return { output: { stopped: true, reason: "already stopping" } };
    turn.set(context, { ...t, stopRequested: true });
    if (t.phase === "mutation") return { output: { stopped: true, reason: "a charge is in progress; it will finish and be recorded" } };
    return {
      output: { stopped: true },
      cancelingSteps: [stepRef("CallModel"), stepRef("AwaitApproval"), stepRef("RunReadTool")],
      nextSteps: [StepMovement.of(stepRef("Resolve"), { turnId: t.turnId })],
    };
  }
}

declareRPCMethod(TravelAssistantFlow, "sendMessage", {
  inputCodec: passthrough<Inbound>("Inbound"), outputCodec: passthrough<{ queued: boolean }>("Queued"),
});
declareRPCMethod(TravelAssistantFlow, "getQueuedMessages", {
  outputCodec: passthrough<Inbound[]>("InboundList"), loadChannels: [inbox],
});
declareRPCMethod(TravelAssistantFlow, "setModel", { inputCodec: stringCodec, outputCodec: stringCodec });
declareRPCMethod(TravelAssistantFlow, "decideApproval", {
  inputCodec: passthrough<ApprovalDecision>("ApprovalDecision"),
  outputCodec: passthrough<{ accepted: boolean; reason?: string }>("Accepted"),
  lockAttributes: lockTurn, isTransactional: true,
});
declareRPCMethod(TravelAssistantFlow, "stopAnswer", {
  inputCodec: stringCodec, outputCodec: passthrough<{ stopped: boolean; reason?: string }>("Stopped"),
  lockAttributes: lockTurn, isTransactional: true,
});

export { READ_TOOLS, ChannelMap, booleanCodec };
