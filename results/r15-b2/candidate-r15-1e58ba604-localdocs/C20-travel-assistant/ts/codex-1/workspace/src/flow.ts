import { createHash } from "node:crypto";
import {
  Attribute, ExecuteFailure, StepList, StepMovement, Stream, Timer, Wait,
  deadEnd, goTo, jsonCodec, rpc, voidCodec,
} from "@superdurable/dex";
import type {
  AsyncContext, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { TranscriptArchive } from "./archive.js";
import {
  append, archiveThreshold, isCardAction, maxQueuedMessages, recentToKeep,
} from "./domain.js";
import type { ActiveTurn, Conversation, Model, RequestedTool, ToolOutcome } from "./domain.js";
import { chatContext, parseTool, TravelServices } from "./services.js";
import type { Completion } from "./services.js";

export const conversation = new Attribute("conversation", jsonCodec<Conversation>());

export interface DraftUpdate {
  turnId: string;
  segment: "initial" | "after_tool";
  attempt: number;
  text: string;
}

export const drafts = new Stream("answer-drafts", jsonCodec<DraftUpdate>(), 4 * 1024 * 1024);

interface TurnKey { turnId: string }
interface AnswerResult extends TurnKey {
  text: string;
  request?: RequestedTool;
}
interface ToolResult extends TurnKey { request: RequestedTool; outcome: ToolOutcome }
interface ArchiveResult { through: number; summary: string }
type Rejection = { accepted: false; reason: string };
type Accepted = { accepted: true };
type ActionResult = Accepted | Rejection;

const lock = [conversation.lock()];
const locked: StepOptions = { executeLockAttributes: lock };
const network: StepOptions = {
  executeMethodTimeoutMs: 110_000,
  heartbeatTimeoutMs: 110_000,
  executeRetry: { maximumAttempts: 3, totalDurationMs: 360_000 },
};

function stateOf(context: Context): Conversation {
  const state = conversation.get(context);
  if (!state) throw new Error("Conversation was not initialized");
  return state;
}

function current(state: Conversation, key: TurnKey, ...phases: ActiveTurn["phase"][]): ActiveTurn | undefined {
  const active = state.active;
  return active?.turnId === key.turnId && phases.includes(active.phase) ? active : undefined;
}

function finish(state: Conversation, active: ActiveTurn, status: "completed" | "stopped" | "failed", text: string): void {
  append(state, { turnId: active.turnId, role: "assistant", text, model: active.model, status });
  state.active = undefined;
  state.phase = "dispatching";
}

function recordTool(state: Conversation, active: ActiveTurn, request: RequestedTool, outcome: ToolOutcome): void {
  append(state, {
    turnId: active.turnId,
    role: "tool",
    text: JSON.stringify({ name: request.name, outcome }),
    tool: { request, outcome },
  });
}

function combineText(first: string | undefined, second: string): string {
  return first && second ? first + "\n\n" + second : first || second;
}

function writeDraft(context: AsyncContext, update: DraftUpdate, text: string): void {
  context.cancellationSignal.throwIfAborted();
  drafts.write(context, { ...update, text });
}

// dex:group group-id:initialize group-label:"Initialize"
// dex:explanation text:"Open a durable conversation ready to receive messages."
class OpenConversation implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType(): string { return "OpenConversation"; }
  execute(_context: Context, _input: void): StepDecision { return deadEnd(); }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Start the oldest waiting message or schedule transcript maintenance."
class StartNextTurn implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType(): string { return "StartNextTurn"; }
  getStepOptions(): StepOptions { return locked; }

  execute(context: Context): StepDecision {
    const state = stateOf(context);
    if (state.phase !== "dispatching") return deadEnd();
    if (state.recent.length >= archiveThreshold) {
      state.phase = "archiving";
      conversation.set(context, state);
      return goTo(ArchiveTranscript, undefined);
    }
    const message = state.queue.shift();
    if (!message) {
      state.phase = "idle";
      conversation.set(context, state);
      return deadEnd();
    }
    state.phase = "active";
    state.active = { turnId: message.turnId, model: state.model, phase: "writing" };
    append(state, { turnId: message.turnId, role: "user", text: message.text });
    conversation.set(context, state);
    return goTo(WriteAnswer, { turnId: message.turnId });
  }
}

// dex:group group-id:archive group-label:"Archive transcript"
// dex:explanation text:"Archive older entries and summarize them for subsequent answers."
class ArchiveTranscript implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly archive: TranscriptArchive, private readonly services: TravelServices) {}
  getStepType(): string { return "ArchiveTranscript"; }
  getStepOptions(): StepOptions {
    return { ...network, executeFailure: ExecuteFailure.proceedTo(RetryArchive) };
  }

  async execute(context: AsyncContext): Promise<StepDecision> {
    const state = stateOf(context);
    let count = state.recent.length - recentToKeep;
    while (count > 0 && state.recent[count - 1]?.turnId === state.recent[count]?.turnId) count--;
    const entries = state.recent.slice(0, count);
    const last = entries.at(-1);
    if (!last) throw new Error("No transcript entries to archive");
    this.archive.append(context.flowId, entries);
    const summary = await this.services.summarize(state.model, state.summary, entries, context.cancellationSignal);
    return goTo(CommitArchive, { through: last.seq, summary });
  }
}

// dex:group group-id:archive group-label:"Archive transcript"
// dex:explanation text:"Advance the archive watermark after the transcript and summary are available."
class CommitArchive implements Step<ArchiveResult> {
  getStepType(): string { return "CommitArchive"; }
  getStepOptions(): StepOptions { return locked; }

  execute(context: Context, result: ArchiveResult): StepDecision {
    const state = stateOf(context);
    state.archivedThrough = result.through;
    state.summary = result.summary;
    state.recent = state.recent.filter((entry) => entry.seq > result.through);
    state.phase = "dispatching";
    conversation.set(context, state);
    return goTo(StartNextTurn, undefined);
  }
}

// dex:group group-id:archive group-label:"Archive transcript"
// dex:explanation text:"Wait before retrying an unavailable transcript archive."
class RetryArchive implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType(): string { return "RetryArchive"; }
  waitFor(): Wait { return Wait.allOf(Timer.byDuration(10_000, "archive-retry")); }
  execute(): StepDecision { return goTo(ArchiveTranscript, undefined); }
}

// dex:group group-id:answer group-label:"Write answer"
// dex:explanation text:"Stream a model answer using the model selected for this turn."
class WriteAnswer implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "WriteAnswer"; }
  getStepOptions(): StepOptions {
    return { ...network, executeFailure: ExecuteFailure.proceedTo(AnswerFailed) };
  }

  async execute(context: AsyncContext, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const active = current(state, key, "writing");
    if (!active) return deadEnd();
    const tool = active.tool && active.outcome
      ? { request: active.tool, outcome: active.outcome, draft: active.draft }
      : undefined;
    const messages = chatContext(state.summary, state.recent, key.turnId, tool);
    const update: DraftUpdate = {
      turnId: key.turnId, segment: tool ? "after_tool" : "initial", attempt: context.attempt, text: "",
    };
    writeDraft(context, update, active.draft ?? "");
    let lastWrite = 0;
    let completion: Completion | undefined;
    for await (const part of this.services.complete(active.model, messages, context.cancellationSignal)) {
      if (part.final || Date.now() - lastWrite >= 35) {
        writeDraft(context, update, combineText(active.draft, part.text));
        lastWrite = Date.now();
      }
      if (part.final) completion = part;
    }
    if (!completion) throw new Error("Model stream ended without a completion");

    let request: RequestedTool | undefined;
    if (completion.call) {
      if (tool) throw new Error("Unexpected tool call following a tool result");
      const id = "travel-" + createHash("sha256")
        .update(JSON.stringify([context.flowId, context.runId, key.turnId]))
        .digest("hex");
      request = parseTool(completion.call, id);
    }
    return goTo(RecordAnswer, { ...key, text: completion.text, request });
  }
}

// dex:group group-id:answer group-label:"Write answer"
// dex:explanation text:"Save the answer or expose an immutable proposed tool request."
class RecordAnswer implements Step<AnswerResult> {
  getStepType(): string { return "RecordAnswer"; }
  getStepOptions(): StepOptions { return locked; }

  execute(context: Context, result: AnswerResult): StepDecision {
    const state = stateOf(context);
    const active = current(state, result, "writing");
    if (!active) return deadEnd();
    if (!result.request) {
      finish(state, active, "completed", combineText(active.draft, result.text));
      conversation.set(context, state);
      return goTo(StartNextTurn, undefined);
    }
    active.draft = result.text;
    active.tool = result.request;
    if (isCardAction(result.request.name)) {
      active.phase = "approval";
      conversation.set(context, state);
      return deadEnd();
    }
    active.phase = "lookup";
    conversation.set(context, state);
    return goTo(RunLookup, { turnId: result.turnId });
  }
}

// dex:group group-id:answer group-label:"Write answer"
// dex:explanation text:"Save the turn failure and release the next queued message."
class AnswerFailed implements Step<TurnKey> {
  getStepType(): string { return "AnswerFailed"; }
  getStepOptions(): StepOptions { return locked; }

  execute(context: Context, key: TurnKey): StepDecision {
    const state = stateOf(context);
    const active = current(state, key, "writing");
    if (!active) return deadEnd();
    finish(state, active, "failed", combineText(active.draft, "I couldn’t finish the answer. Please try again."));
    conversation.set(context, state);
    return goTo(StartNextTurn, undefined);
  }
}

// dex:group group-id:lookup group-label:"Look up travel information"
// dex:explanation text:"Call the flight search or travel policy service."
class RunLookup implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "RunLookup"; }
  getStepOptions(): StepOptions {
    return { ...network, executeFailure: ExecuteFailure.proceedTo(LookupFailed) };
  }

  async execute(context: AsyncContext, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const request = current(state, key, "lookup")?.tool;
    if (!request || isCardAction(request.name)) return deadEnd();
    const outcome = await this.services.runTool(state.employee, request, context.cancellationSignal);
    return goTo(RecordToolResult, { ...key, request, outcome });
  }
}

// dex:group group-id:lookup group-label:"Look up travel information"
// dex:explanation text:"Pass an unavailable read-only tool result back to the model."
class LookupFailed implements Step<TurnKey> {
  getStepType(): string { return "LookupFailed"; }

  execute(context: Context, key: TurnKey): StepDecision {
    const request = current(stateOf(context), key, "lookup")?.tool;
    if (!request) return deadEnd();
    const outcome: ToolOutcome = { status: "failed", data: "The travel lookup did not return a result." };
    return goTo(RecordToolResult, { ...key, request, outcome });
  }
}

// dex:group group-id:card group-label:"Settle approved card action"
// dex:explanation text:"Execute the approved booking or cancellation with its stable payment reference."
class RunCardAction implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType(): string { return "RunCardAction"; }
  getStepOptions(): StepOptions {
    return { ...network, executeDurability: "sync", executeFailure: ExecuteFailure.proceedTo(RetryCardAction) };
  }

  async execute(context: AsyncContext, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const request = current(state, key, "card_action", "settling")?.tool;
    if (!request || !isCardAction(request.name)) return deadEnd();
    const outcome = await this.services.runTool(state.employee, request, context.cancellationSignal);
    return goTo(RecordToolResult, { ...key, request, outcome });
  }
}

// dex:group group-id:card group-label:"Settle approved card action"
// dex:explanation text:"Back off durably before retrying an uncertain card action with the same reference."
class RetryCardAction implements Step<TurnKey> {
  getStepType(): string { return "RetryCardAction"; }
  waitFor(): Wait { return Wait.allOf(Timer.byDuration(10_000, "card-action-retry")); }
  execute(_context: Context, key: TurnKey): StepDecision { return goTo(RunCardAction, key); }
}

// dex:group group-id:tool-result group-label:"Record tool result"
// dex:explanation text:"Save the tool result and either continue or release a stopped turn."
class RecordToolResult implements Step<ToolResult> {
  getStepType(): string { return "RecordToolResult"; }
  getStepOptions(): StepOptions { return locked; }

  execute(context: Context, result: ToolResult): StepDecision {
    const state = stateOf(context);
    const active = current(state, result, "lookup", "card_action", "settling");
    if (!active || active.tool?.requestId !== result.request.requestId) return deadEnd();
    recordTool(state, active, result.request, result.outcome);
    if (active.phase === "settling") {
      state.active = undefined;
      state.phase = "dispatching";
      conversation.set(context, state);
      return goTo(StartNextTurn, undefined);
    }
    active.phase = "writing";
    active.outcome = result.outcome;
    conversation.set(context, state);
    return goTo(WriteAnswer, { turnId: result.turnId });
  }
}

export class TravelConversation implements Flow<void> {
  readonly inputCodec = voidCodec;
  private readonly open = new OpenConversation();
  private readonly startNext = new StartNextTurn();
  private readonly archive: ArchiveTranscript;
  private readonly commitArchive = new CommitArchive();
  private readonly retryArchive = new RetryArchive();
  private readonly writeAnswer: WriteAnswer;
  private readonly recordAnswer = new RecordAnswer();
  private readonly answerFailed = new AnswerFailed();
  private readonly lookup: RunLookup;
  private readonly lookupFailed = new LookupFailed();
  private readonly cardAction: RunCardAction;
  private readonly retryCardAction = new RetryCardAction();
  private readonly recordToolResult = new RecordToolResult();

  constructor(services: TravelServices, archive: TranscriptArchive) {
    this.archive = new ArchiveTranscript(archive, services);
    this.writeAnswer = new WriteAnswer(services);
    this.lookup = new RunLookup(services);
    this.cardAction = new RunCardAction(services);
  }

  getFlowType(): string { return "TravelConversation"; }
  getSteps(): StepList<void> {
    return StepList.startStep(this.open).otherSteps(
      this.startNext, this.archive, this.commitArchive, this.retryArchive,
      this.writeAnswer, this.recordAnswer, this.answerFailed, this.lookup,
      this.lookupFailed, this.cardAction, this.retryCardAction, this.recordToolResult,
    );
  }
  getPersistenceSchema(): PersistenceSchema { return { attributes: [conversation], streams: [drafts] }; }

  @rpc({ lockAttributes: lock })
  sendMessage(context: Context, input: { text: string }): RPCResult<{ accepted: true; turnId: string } | Rejection> {
    const state = stateOf(context);
    if (state.queue.length >= maxQueuedMessages) return { output: { accepted: false, reason: "queue_full" } };
    const turnId = String(state.nextTurn++);
    state.queue.push({ turnId, text: input.text });
    const wake = state.phase === "idle";
    if (wake) state.phase = "dispatching";
    conversation.set(context, state);
    if (wake) {
      return { output: { accepted: true, turnId }, nextSteps: [StepMovement.of(StartNextTurn, undefined)] };
    }
    return { output: { accepted: true, turnId } };
  }

  @rpc({ lockAttributes: lock })
  setModel(context: Context, input: { model: Model }): RPCResult<Accepted> {
    const state = stateOf(context);
    state.model = input.model;
    conversation.set(context, state);
    return { output: { accepted: true } };
  }

  @rpc({ lockAttributes: lock })
  decideApproval(context: Context, input: { requestId: string; approve: boolean }): RPCResult<ActionResult> {
    const state = stateOf(context);
    const active = state.active;
    const request = active?.tool;
    if (!active || active.phase !== "approval" || request?.requestId !== input.requestId || !isCardAction(request.name)) {
      return { output: { accepted: false, reason: "approval_not_pending" } };
    }
    const key = { turnId: active.turnId };
    if (input.approve === true) {
      active.phase = "card_action";
      conversation.set(context, state);
      return { output: { accepted: true }, nextSteps: [StepMovement.of(RunCardAction, key)] };
    }

    const outcome: ToolOutcome = { status: "declined", data: "Employee declined this request." };
    recordTool(state, active, request, outcome);
    active.outcome = outcome;
    active.phase = "writing";
    conversation.set(context, state);
    return { output: { accepted: true }, nextSteps: [StepMovement.of(WriteAnswer, key)] };
  }

  @rpc({ lockAttributes: lock })
  stopAnswer(context: Context, key: TurnKey): RPCResult<ActionResult> {
    const state = stateOf(context);
    const active = current(state, key, "writing", "approval", "lookup", "card_action", "settling");
    if (!active) return { output: { accepted: false, reason: "turn_not_active" } };
    if (active.phase === "settling") return { output: { accepted: true } };
    if (active.phase === "card_action") {
      append(state, {
        turnId: active.turnId, role: "assistant", model: active.model, status: "stopped", text: active.draft ?? "",
      });
      active.phase = "settling";
      conversation.set(context, state);
      return { output: { accepted: true } };
    }

    finish(state, active, "stopped", active.draft ?? "");
    conversation.set(context, state);
    return {
      output: { accepted: true },
      cancelingSteps: [WriteAnswer, RunLookup],
      nextSteps: [StepMovement.of(StartNextTurn, undefined)],
    };
  }
}
