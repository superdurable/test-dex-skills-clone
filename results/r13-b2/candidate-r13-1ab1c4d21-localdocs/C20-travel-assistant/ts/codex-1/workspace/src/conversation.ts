import { randomUUID } from "node:crypto";
import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Stream, Timer, Wait, deadEnd,
  goTo, jsonCodec, rpc,
} from "@superdurable/dex";
import type { Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions } from "@superdurable/dex";
import type { Transcript } from "./history.js";
import { parseRequest } from "./services.js";
import type { Completion, TravelServices } from "./services.js";
import { asChat } from "./types.js";
import type { Entry, HistoryMessage, Memory, Model, Outcome, Preview, Turn, UserMessage } from "./types.js";

export const employee = new Attribute("employee", jsonCodec<{ id: string }>());
const preference = new Attribute("model-preference", jsonCodec<{ model: Model }>());
const inbox = new Channel("inbox", jsonCodec<UserMessage>());
const queued = new Attribute("queued-messages", jsonCodec<UserMessage[]>());
const active = new Attribute("active-turn", jsonCodec<Turn>());
const memory = new Attribute("model-memory", jsonCodec<Memory>());
export const previews = new Stream("answer-previews", jsonCodec<Preview>(), 16 * 1024 * 1024);
const controlLock = { lockAttributes: [active.lock()] };
const controlStep = { executeLockAttributes: [active.lock()] };
const maxQueue = 100;
const maxRounds = 6;
const stateSync = { executeDurability: "sync" } as const;
const modelCall = { executeMethodTimeoutMs: 45_000, heartbeatTimeoutMs: 45_000,
  executeRetry: { maximumAttempts: 3, totalDurationMs: 150_000 } } as const;
const toolCall = { executeMethodTimeoutMs: 12_000, heartbeatTimeoutMs: 12_000,
  executeRetry: { maximumAttempts: 5, totalDurationMs: 90_000 } } as const;

interface TurnKey { turnId: string }
interface ModelResult extends TurnKey { completion: Completion }
interface ToolResult extends TurnKey { outcome: Outcome }
interface Archived extends TurnKey { memory: Memory }
type Action = { ok: true } | { ok: false; reason: string };

function reject(reason: string): RPCResult<Action> {
  return { output: { ok: false, reason } };
}

function current(context: Context, key: TurnKey): Turn | undefined {
  const turn = active.get(context);
  return turn?.id === key.turnId ? turn : undefined;
}

function getMemory(context: Context): Memory {
  return memory.get(context) ?? { archivedThrough: 0, summary: "", recent: [] };
}

function numbered(turn: Turn | undefined, archivedThrough: number): HistoryMessage[] {
  return turn?.entries.map((entry, index) => ({
    ...entry, sequence: archivedThrough + index + 1, turnId: turn.id,
  })) ?? [];
}

function recordTool(turn: Turn, outcome: Outcome): void {
  const call = turn.pendingCalls.shift();
  if (!call) throw new Error("Turn has no pending tool");
  turn.entries.push({
    kind: "tool", callId: call.id, name: call.function.name,
    ...(turn.approval ? { requestId: turn.approval.requestId } : {}), outcome,
  });
  delete turn.approval;
  delete turn.readRequest;
}

function finish(turn: Turn, status?: Extract<Entry, { kind: "status" }>): void {
  while (turn.pendingCalls.length) {
    recordTool(turn, { status: "skipped", result: "The turn ended before this tool ran." });
  }
  if (status) turn.entries.push(status);
  turn.phase = "archiving";
}

const stopped = { kind: "status", status: "stopped", text: "Answer stopped." } as const;
const failed = { kind: "status", status: "failed", text: "The assistant could not finish this answer." } as const;

// dex:group group-id:conversation group-label:"Employee conversation"
// dex:explanation text:"Take one queued message and freeze the model for its answer."
class BeginTurn implements Step<void> {
  getStepType(): string { return "BeginTurn"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync, waitForDurability: "sync" }; }
  waitFor(): Wait { return Wait.until(inbox.forOne()); }

  execute(context: Context, _input: void): StepDecision {
    const [message] = inbox.results(context);
    const backlog = queued.get(context) ?? [];
    if (!message || message.id !== backlog[0]?.id) throw new Error("Inbox and queue differ");
    const model = preference.get(context)?.model ?? "fast";
    queued.set(context, backlog.slice(1));
    active.set(context, {
      id: message.id, model, phase: "generating", round: 1,
      entries: [{ kind: "user", message }], pendingCalls: [],
    });
    return goTo(GenerateAnswer, { turnId: message.id });
  }
}

// dex:group group-id:answer group-label:"Generate answer"
// dex:explanation text:"Call the selected model with bounded context and publish live answer previews."
class GenerateAnswer implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "GenerateAnswer"; }
  getStepOptions(): StepOptions {
    return { ...modelCall, ...stateSync, executeFailure: ExecuteFailure.proceedTo(AnswerFailed) };
  }

  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const turn = current(context, key);
    if (turn?.phase !== "generating") return deadEnd();
    const { summary, recent } = getMemory(context);
    const config = "You are the company travel assistant. Use the travel tools for current facts. Explain financial outcomes accurately. Never claim a booking or cancellation succeeded unless its tool result confirms it.";
    const generationId = randomUUID();
    let lastSent = "";
    let lastSentAt = 0;
    const completionStream = this.services.complete(turn.model, [
      { role: "system", content: config + (summary ? `\nEarlier conversation summary:\n${summary}` : "") },
      ...recent.flat(),
      ...asChat(turn.entries),
    ], turn.round < maxRounds, context.cancellationSignal);
    for await (const event of completionStream) {
      context.cancellationSignal.throwIfAborted();
      const text = typeof event === "string" ? event : event.text;
      const now = Date.now();
      if (text !== lastSent && (typeof event !== "string" || now - lastSentAt >= 60)) {
        previews.write(context, { turnId: turn.id, round: turn.round, attempt: context.attempt, generationId, text });
        lastSent = text;
        lastSentAt = now;
      }
      if (typeof event !== "string") return goTo(RecordModelResult, { ...key, completion: event });
    }
    throw new Error("Model stream did not deliver a completion");
  }
}

// dex:group group-id:answer group-label:"Generate answer"
// dex:explanation text:"Commit the model text or its tool proposals before taking further action."
class RecordModelResult implements Step<ModelResult> {
  getStepType(): string { return "RecordModelResult"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync }; }

  execute(context: Context, input: ModelResult): StepDecision {
    const turn = current(context, input);
    if (turn?.phase !== "generating") return deadEnd();
    const { text, calls } = input.completion;
    turn.entries.push({
      kind: "assistant", text, model: turn.model, ...(calls.length ? { toolCalls: calls } : {}),
    });
    turn.pendingCalls = calls;
    if (!calls.length || turn.round >= maxRounds) {
      finish(turn, calls.length || !text ? failed : undefined);
      active.set(context, turn);
      return goTo(ArchiveTurn, { turnId: turn.id });
    }
    turn.phase = "planning";
    active.set(context, turn);
    return goTo(AdvanceTurn, { turnId: turn.id });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Run read-only tools or save an exact financial proposal for employee approval."
class AdvanceTurn implements Step<TurnKey> {
  getStepType(): string { return "AdvanceTurn"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync }; }

  execute(context: Context, key: TurnKey): StepDecision {
    const turn = current(context, key);
    if (turn?.phase !== "planning") return deadEnd();
    for (const call of turn.pendingCalls.slice()) {
      const request = parseRequest(call);
      if (!request) {
        recordTool(turn, { status: "rejected", result: "The proposed tool or arguments were invalid." });
        continue;
      }
      if (request.name === "book_flight" || request.name === "cancel_booking") {
        const requestId = randomUUID();
        turn.approval = { ...request, requestId, reference: `travel-${requestId}` };
        turn.phase = "approval";
        active.set(context, turn);
        return deadEnd();
      }
      turn.readRequest = request;
      turn.phase = "reading";
      active.set(context, turn);
      return goTo(RunReadTool, key);
    }
    turn.phase = "generating";
    turn.round++;
    active.set(context, turn);
    return goTo(GenerateAnswer, key);
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Search for flights or read the travel policy."
class RunReadTool implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "RunReadTool"; }
  getStepOptions(): StepOptions {
    return { ...toolCall, ...stateSync, executeFailure: ExecuteFailure.proceedTo(ReadFailed) };
  }

  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const turn = current(context, key);
    if (turn?.phase !== "reading" || !turn.readRequest) return deadEnd();
    const outcome = await this.services.read(turn.readRequest, context.cancellationSignal);
    return goTo(RecordToolResult, { ...key, outcome });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Apply the approved charge or credit using its stable provider reference."
class RunFinancialTool implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "RunFinancialTool"; }
  getStepOptions(): StepOptions {
    return { ...toolCall, ...stateSync, executeFailure: ExecuteFailure.proceedTo(FinancialFailed) };
  }

  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const turn = current(context, key);
    const identity = employee.get(context);
    if (!turn?.approval || !identity || !["financial", "stopping"].includes(turn.phase)) {
      throw new Error("Financial step is missing its committed approval");
    }
    const outcome = await this.services.financial(identity.id, turn.approval, context.cancellationSignal);
    return goTo(RecordToolResult, { ...key, outcome });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Keep the tool outcome even when the employee stopped the answer."
class RecordToolResult implements Step<ToolResult> {
  getStepType(): string { return "RecordToolResult"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync }; }

  execute(context: Context, input: ToolResult): StepDecision {
    const turn = current(context, input);
    if (!turn || !["reading", "financial", "stopping"].includes(turn.phase)) return deadEnd();
    recordTool(turn, input.outcome);
    if (turn.phase === "stopping") {
      finish(turn);
      active.set(context, turn);
      return goTo(ArchiveTurn, { turnId: turn.id });
    }
    turn.phase = "planning";
    active.set(context, turn);
    return goTo(AdvanceTurn, { turnId: turn.id });
  }
}

// dex:group group-id:answer group-label:"Generate answer"
// dex:explanation text:"Save a failed answer and release the conversation for the next message."
class AnswerFailed implements Step<TurnKey> {
  getStepType(): string { return "AnswerFailed"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync }; }

  execute(context: Context, key: TurnKey): StepDecision {
    const turn = current(context, key);
    if (turn?.phase !== "generating") return deadEnd();
    finish(turn, failed);
    active.set(context, turn);
    return goTo(ArchiveTurn, key);
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Tell the model when a search or policy lookup could not be completed."
class ReadFailed implements Step<TurnKey> {
  getStepType(): string { return "ReadFailed"; }
  execute(_context: Context, key: TurnKey): StepDecision {
    return goTo(RecordToolResult, { ...key, outcome: { status: "rejected", result: "The read-only service was unavailable." } });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Record an unresolved financial outcome with the original request reference."
class FinancialFailed implements Step<TurnKey> {
  getStepType(): string { return "FinancialFailed"; }
  execute(context: Context, key: TurnKey): StepDecision {
    const reference = current(context, key)?.approval?.reference;
    return goTo(RecordToolResult, {
      ...key, outcome: {
        status: "unknown",
        result: { reference, message: "The travel service did not confirm the outcome. Reconcile this reference before making a new request." },
      },
    });
  }
}

// dex:group group-id:history group-label:"Save history"
// dex:explanation text:"Archive complete transcript entries and compact the model context."
class ArchiveTurn implements Step<TurnKey> {
  constructor(private readonly transcript: Transcript, private readonly services: TravelServices) {}
  getStepType(): string { return "ArchiveTurn"; }
  getStepOptions(): StepOptions {
    return {
      ...stateSync, executeMethodTimeoutMs: 15_000, heartbeatTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 50_000 },
      executeFailure: ExecuteFailure.proceedTo(RetryArchive),
    };
  }

  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const turn = current(context, key);
    if (turn?.phase !== "archiving") return deadEnd();
    const saved = getMemory(context);
    const rows = numbered(turn, saved.archivedThrough);
    const recent = [...saved.recent, asChat(turn.entries)];
    const older = [];
    while (recent.length > 8 || JSON.stringify(recent).length > 32_000) {
      older.push(recent.shift()!);
    }
    let summary = saved.summary;
    if (older.length) {
      try {
        summary = await this.services.summarize(summary, older, turn.model,
          AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(8_000)]));
      } catch (error) {
        context.cancellationSignal.throwIfAborted();
        console.warn("Conversation summary unavailable", error);
        const excerpts = older.flat().map(message => `${message.role}: ${message.content ?? ""}`).join("\n");
        summary = [summary.slice(-800), excerpts.slice(-1_200)].filter(Boolean).join("\n").slice(-2_000);
      }
    }
    this.transcript.append(context.flowId, rows);
    return goTo(CommitArchive, {
      ...key, memory: { summary, recent, archivedThrough: saved.archivedThrough + rows.length },
    });
  }
}

// dex:group group-id:history group-label:"Save history"
// dex:explanation text:"Advance the visible archive watermark and take the next queued message."
class CommitArchive implements Step<Archived> {
  getStepType(): string { return "CommitArchive"; }
  getStepOptions(): StepOptions { return { ...controlStep, ...stateSync }; }

  execute(context: Context, input: Archived): StepDecision {
    if (current(context, input)?.phase !== "archiving") return deadEnd();
    memory.set(context, input.memory);
    active.delete(context);
    return goTo(BeginTurn, undefined);
  }
}

// dex:group group-id:history group-label:"Save history"
// dex:explanation text:"Keep the current transcript durable and retry when the archive is unavailable."
class RetryArchive implements Step<TurnKey> {
  getStepType(): string { return "RetryArchive"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(5_000)); }
  execute(_context: Context, key: TurnKey): StepDecision { return goTo(ArchiveTurn, key); }
}

export class TravelConversation implements Flow<void> {
  private readonly beginTurn = new BeginTurn();
  private readonly generateAnswer: GenerateAnswer;
  private readonly recordModel = new RecordModelResult();
  private readonly advanceTurn = new AdvanceTurn();
  private readonly runRead: RunReadTool;
  private readonly runFinancial: RunFinancialTool;
  private readonly recordTool = new RecordToolResult();
  private readonly answerFailed = new AnswerFailed();
  private readonly readFailed = new ReadFailed();
  private readonly financialFailed = new FinancialFailed();
  private readonly archiveTurn: ArchiveTurn;
  private readonly commitArchive = new CommitArchive();
  private readonly retryArchive = new RetryArchive();

  constructor(services: TravelServices, transcript: Transcript) {
    this.generateAnswer = new GenerateAnswer(services);
    this.runRead = new RunReadTool(services);
    this.runFinancial = new RunFinancialTool(services);
    this.archiveTurn = new ArchiveTurn(transcript, services);
  }

  getFlowType(): string { return "TravelConversation"; }
  getSteps(): StepList<void> {
    return StepList.startStep<void>(this.beginTurn).otherSteps(
      this.generateAnswer, this.recordModel, this.advanceTurn, this.runRead, this.runFinancial,
      this.recordTool, this.answerFailed, this.readFailed, this.financialFailed, this.archiveTurn,
      this.commitArchive, this.retryArchive,
    );
  }
  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [employee, preference, queued, active, memory], channels: [inbox], streams: [previews] };
  }

  @rpc(controlLock)
  sendMessage(context: Context, input: { text: string }): RPCResult<Action & { messageId?: string }> {
    if (typeof input?.text !== "string" || !input.text.trim() || input.text.length > 8_000) {
      return reject("Message text must contain 1 to 8000 characters.");
    }
    const backlog = queued.get(context) ?? [];
    if (backlog.length >= maxQueue) return reject("The inbox is full. Try again after a queued message starts.");
    const message = { id: randomUUID(), text: input.text, receivedAt: new Date().toISOString() };
    inbox.publish(context, message);
    queued.set(context, [...backlog, message]);
    return { output: { ok: true, messageId: message.id } };
  }

  @rpc(controlLock)
  setModel(context: Context, input: { model: Model }): RPCResult<Action> {
    if (input?.model !== "fast" && input?.model !== "careful") return reject("Unknown model.");
    preference.set(context, input);
    return { output: { ok: true } };
  }

  @rpc(controlLock)
  decideApproval(context: Context, input: { requestId: string; decision: "approved" | "denied" }): RPCResult<Action> {
    if (input?.decision !== "approved" && input?.decision !== "denied") return reject("Invalid approval decision.");
    const turn = active.get(context);
    if (turn?.phase !== "approval" || turn.approval?.requestId !== input.requestId) {
      return reject("That financial request is no longer awaiting approval.");
    }
    turn.entries.push({ kind: "approval", request: turn.approval, decision: input.decision });
    if (input.decision === "approved") {
      turn.phase = "financial";
      active.set(context, turn);
      return { output: { ok: true }, nextSteps: [StepMovement.of(RunFinancialTool, { turnId: turn.id })] };
    }
    recordTool(turn, { status: "skipped", result: "The employee denied the request." });
    turn.phase = "planning";
    active.set(context, turn);
    return { output: { ok: true }, nextSteps: [StepMovement.of(AdvanceTurn, { turnId: turn.id })] };
  }

  @rpc(controlLock)
  stopAnswer(context: Context, input: TurnKey): RPCResult<Action> {
    const turn = current(context, input);
    if (!turn || turn.phase === "archiving" || turn.phase === "stopping") {
      return reject("That answer is no longer running.");
    }
    if (turn.phase === "financial") {
      turn.phase = "stopping";
      turn.entries.push(stopped);
      active.set(context, turn);
      return { output: { ok: true } };
    }
    if (turn.phase === "approval" && turn.approval) {
      turn.entries.push({ kind: "approval", request: turn.approval, decision: "stopped" });
    }
    finish(turn, stopped);
    active.set(context, turn);
    return {
      output: { ok: true },
      cancelingSteps: [GenerateAnswer, RecordModelResult, AnswerFailed, AdvanceTurn, RunReadTool, ReadFailed, RecordToolResult],
      nextSteps: [StepMovement.of(ArchiveTurn, input)],
    };
  }

  @rpc()
  readConversation(context: Context): RPCResult<ConversationSnapshot> {
    const turn = active.get(context);
    const { archivedThrough } = getMemory(context);
    return {
      output: {
        model: preference.get(context)?.model ?? "fast",
        queued: queued.get(context) ?? [],
        turn: turn ? {
          id: turn.id, model: turn.model, round: turn.round, phase: turn.phase,
          answerRunning: !["archiving", "stopping"].includes(turn.phase),
        } : null,
        approval: turn?.phase === "approval" ? turn.approval ?? null : null,
        archivedThrough,
        unarchived: numbered(turn, archivedThrough),
      },
    };
  }
}

export interface ConversationSnapshot {
  model: Model;
  queued: UserMessage[];
  turn: Pick<Turn, "id" | "model" | "round" | "phase"> & { answerRunning: boolean } | null;
  approval: Turn["approval"] | null;
  archivedThrough: number;
  unarchived: HistoryMessage[];
}
