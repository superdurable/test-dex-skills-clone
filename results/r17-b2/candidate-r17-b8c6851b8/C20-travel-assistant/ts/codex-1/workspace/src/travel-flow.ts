import {
  Attribute, Channel, ExecuteFailure, StepList, StepMovement, Stream, Timer, Wait,
  booleanCodec, deadEnd, goTo, jsonCodec, rpc, voidCodec,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  append, isFinancial, modelMessages, recentTurn, stableId,
  type ActiveTurn, type Conversation, type LiveText, type Model, type RecentTurn, type Tool,
  type ToolResult, type UserMessage,
} from "./domain.js";
import { ServiceError, TravelServices } from "./services.js";
import { TranscriptArchive } from "./archive.js";

export const conversation = new Attribute("conversation", jsonCodec<Conversation>()).writesRequireLock();
export const liveText = new Stream("answer-text", jsonCodec<LiveText>(), 16 * 1024 * 1024);
const messageReady = new Channel("message-ready", booleanCodec);
const approvalReady = new Channel("approval-ready", booleanCodec);
const MAX_QUEUE = 256;
const RECENT_TURNS = 8;

interface TurnKey { turnId: string }
interface Generated extends TurnKey { text: string; tool?: Tool }
interface CompletedTool extends TurnKey { result: ToolResult }
interface ArchiveReady extends TurnKey { summary: string; recent: RecentTurn[] }

function stateOf(context: Context): Conversation {
  const state = conversation.get(context);
  if (!state) throw new Error("Conversation state is missing");
  return state;
}

function matchingTurn(state: Conversation, key: TurnKey, phase: ActiveTurn["phase"]): ActiveTurn | undefined {
  const turn = state.active;
  return turn?.id === key.turnId && turn.phase === phase ? turn : undefined;
}

function requiredTurn(state: Conversation, key: TurnKey, phase: ActiveTurn["phase"]): ActiveTurn {
  const turn = matchingTurn(state, key, phase);
  if (!turn) throw new Error(`Expected ${phase} for turn ${key.turnId}`);
  return turn;
}

function signalFor(context: Context, ms: number): AbortSignal {
  return AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(ms)]);
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Wait for an employee message when the conversation is idle."
class WaitForMessage implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "WaitForMessage"; }
  waitFor(): Wait { return Wait.until(messageReady.forOne()); }
  execute(_context: Context, _input: void): StepDecision { return goTo(DispatchMessage, undefined); }
}

// dex:group group-id:conversation group-label:"Conversation"
// dex:explanation text:"Start the oldest queued message with the current model selection."
class DispatchMessage implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "DispatchMessage"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  execute(context: Context): StepDecision {
    const state = stateOf(context);
    if (state.active) return deadEnd();
    const message = state.queue.shift();
    if (!message) return goTo(WaitForMessage, undefined);
    const turn: ActiveTurn = {
      id: stableId(context.runId, String(state.archivedThrough + 1), message.id),
      model: state.selectedModel, phase: "generating",
      generation: 1, entries: [], stopped: false,
    };
    state.active = turn;
    append(state, turn, { kind: "user", message });
    conversation.set(context, state);
    return goTo(GenerateAnswer, { turnId: turn.id });
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Stream the model response and forward its completed text and optional tool request."
class GenerateAnswer implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType() { return "GenerateAnswer"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 120_000, heartbeatTimeoutMs: 120_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 400_000 },
      executeFailure: ExecuteFailure.proceedTo(FailAnswer),
    };
  }
  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const turn = matchingTurn(state, key, "generating");
    if (!turn) return deadEnd();
    const metadata = { ...key, generation: turn.generation, attempt: context.attempt };
    liveText.write(context, { ...metadata, text: "" });
    let emitted = "";
    let lastWrite = 0;
    const events = this.services.generate(
      turn.model, modelMessages(state, turn), signalFor(context, 115_000), !turn.tool,
    );
    for await (const event of events) {
      context.cancellationSignal.throwIfAborted();
      const now = Date.now();
      if (event.text !== emitted && (event.kind === "complete" || now - lastWrite >= 75)) {
        liveText.write(context, { ...metadata, text: event.text });
        emitted = event.text;
        lastWrite = now;
      }
      if (event.kind === "complete") return goTo(CommitAnswer, { ...key, text: event.text, tool: event.tool });
    }
    throw new Error("Incomplete model response");
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Save completed text and decide whether to request a tool."
class CommitAnswer implements Step<Generated> {
  getStepType() { return "CommitAnswer"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  execute(context: Context, input: Generated): StepDecision {
    const state = stateOf(context);
    const turn = matchingTurn(state, input, "generating");
    if (!turn || turn.stopped) return deadEnd();
    if (input.text) append(state, turn, { kind: "assistant", text: input.text, model: turn.model });
    if (!input.tool) {
      if (!input.text) append(state, turn, { kind: "status", status: "failed", text: "The model returned an empty answer." });
      turn.phase = "finishing";
      conversation.set(context, state);
      return goTo(ArchiveTurn, { turnId: turn.id });
    }

    const id = stableId(context.flowId, context.runId, turn.id, String(turn.generation));
    turn.tool = { ...input.tool, id };
    if (isFinancial(input.tool)) {
      const reference = `travel-${id}`;
      turn.approval = { ...input.tool, id, reference };
      turn.phase = "approval";
      append(state, turn, { kind: "tool_request", call: turn.tool, reference });
      conversation.set(context, state);
      return goTo(WaitForApproval, { turnId: turn.id });
    }
    turn.phase = "reading";
    append(state, turn, { kind: "tool_request", call: turn.tool });
    conversation.set(context, state);
    return goTo(ReadTravelTool, { turnId: turn.id });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Search flights or read travel policy without a financial effect."
class ReadTravelTool implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType() { return "ReadTravelTool"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 20_000,
      executeRetry: { maximumAttempts: 3, totalDurationMs: 70_000 },
      executeFailure: ExecuteFailure.proceedTo(FailAnswer),
    };
  }
  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const turn = matchingTurn(stateOf(context), key, "reading");
    if (!turn?.tool) return deadEnd();
    const result = await this.services.read(turn.tool, signalFor(context, 15_000));
    return goTo(CommitToolResult, { ...key, result });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Wait for the employee's decision and durably admit only the approved request."
class WaitForApproval implements Step<TurnKey> {
  getStepType() { return "WaitForApproval"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  waitFor(): Wait { return Wait.until(approvalReady.forOne()); }
  execute(context: Context, key: TurnKey): StepDecision {
    const state = stateOf(context);
    const turn = requiredTurn(state, key, "approval");
    const approval = turn.approval;
    if (!approval) throw new Error("Missing approval request");
    if (turn.stopped) {
      turn.approval = undefined;
      turn.phase = "finishing";
      conversation.set(context, state);
      return goTo(ArchiveTurn, key);
    }
    if (approval.decision === "approve") {
      turn.phase = "financial";
      conversation.set(context, state);
      return goTo(ApplyFinancialTool, key);
    }
    if (approval.decision !== "decline") throw new Error("Missing approval decision");
    turn.approval = undefined;
    turn.phase = "reading";
    conversation.set(context, state);
    return goTo(CommitToolResult, {
      ...key, result: { status: "declined", message: "The employee declined this exact request." },
    });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Apply the admitted booking or cancellation using its original idempotency reference."
class ApplyFinancialTool implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType() { return "ApplyFinancialTool"; }
  getStepOptions(): StepOptions {
    return {
      executeDurability: "sync", executeMethodTimeoutMs: 20_000,
      executeRetry: { maximumAttempts: 8, totalDurationMs: 300_000, maximumIntervalMs: 15_000 },
      executeFailure: ExecuteFailure.proceedTo(RecordUnknownToolResult),
    };
  }
  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const turn = requiredTurn(state, key, "financial");
    const approval = turn.approval;
    if (!approval || approval.decision !== "approve") throw new Error("Missing admitted approval");
    try {
      const result = await this.services.executeFinancialAction(approval, state.employee, signalFor(context, 15_000));
      return goTo(CommitToolResult, { ...key, result });
    } catch (error) {
      if (context.attempt <= 1 && error instanceof ServiceError && error.status >= 400
        && error.status < 500 && ![408, 409, 425, 429].includes(error.status)) {
        return goTo(CommitToolResult, {
          ...key, result: { status: "failed", message: error.message, reference: approval.reference },
        });
      }
      throw error;
    }
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Keep the original reference visible if the provider outcome remains uncertain."
class RecordUnknownToolResult implements Step<TurnKey> {
  getStepType() { return "RecordUnknownToolResult"; }
  execute(context: Context, key: TurnKey): StepDecision {
    const turn = requiredTurn(stateOf(context), key, "financial");
    return goTo(CommitToolResult, {
      ...key, result: {
        status: "unknown", message: "The provider outcome could not be confirmed. Check the reference before taking further action.",
        reference: turn.approval?.reference,
      },
    });
  }
}

// dex:group group-id:tools group-label:"Travel tools"
// dex:explanation text:"Save the provider result and resume the model only while the answer is active."
class CommitToolResult implements Step<CompletedTool> {
  getStepType() { return "CommitToolResult"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  execute(context: Context, input: CompletedTool): StepDecision {
    const state = stateOf(context);
    const turn = state.active;
    if (turn?.id !== input.turnId || !turn.tool || !["reading", "financial"].includes(turn.phase)) {
      return deadEnd();
    }
    append(state, turn, { kind: "tool_result", callId: turn.tool.id, result: input.result });
    turn.approval = undefined;
    turn.toolResult = input.result;
    const key = { turnId: turn.id };
    if (turn.stopped) {
      turn.phase = "finishing";
      conversation.set(context, state);
      return goTo(ArchiveTurn, key);
    }
    turn.phase = "generating";
    turn.generation++;
    conversation.set(context, state);
    return goTo(GenerateAnswer, key);
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Record an answer or read-only tool failure while allowing queued work to continue."
class FailAnswer implements Step<TurnKey> {
  getStepType() { return "FailAnswer"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  execute(context: Context, key: TurnKey): StepDecision {
    const state = stateOf(context);
    const turn = state.active;
    if (turn?.id !== key.turnId || turn.stopped || !["generating", "reading"].includes(turn.phase)) {
      return deadEnd();
    }
    if (turn.phase === "reading" && turn.tool) {
      append(state, turn, { kind: "tool_result", callId: turn.tool.id,
        result: { status: "failed", message: "The travel service could not be reached." } });
    }
    append(state, turn, { kind: "status", status: "failed", text: "The assistant could not finish this answer." });
    turn.phase = "finishing";
    conversation.set(context, state);
    return goTo(ArchiveTurn, key);
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Write immutable transcript records before advancing the visible archive cursor."
class ArchiveTurn implements Step<TurnKey> {
  constructor(private readonly archive: TranscriptArchive) {}
  getStepType() { return "ArchiveTurn"; }
  getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5 }, executeFailure: ExecuteFailure.proceedTo(RetryArchive) };
  }
  execute(context: Context, key: TurnKey): StepDecision {
    const state = stateOf(context);
    const turn = requiredTurn(state, key, "finishing");
    this.archive.store(context.flowId, turn.entries);
    return goTo(CompactContext, key);
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Retry a failed archive without discarding the finished turn."
class RetryArchive implements Step<TurnKey> {
  getStepType() { return "RetryArchive"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(60_000)); }
  execute(_context: Context, key: TurnKey): StepDecision { return goTo(ArchiveTurn, key); }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Fold older turns into a bounded summary once the recent window fills."
class CompactContext implements Step<TurnKey> {
  constructor(private readonly services: TravelServices) {}
  getStepType() { return "CompactContext"; }
  getStepOptions(): StepOptions { return { executeMethodTimeoutMs: 20_000 }; }
  async execute(context: Context, key: TurnKey): Promise<StepDecision> {
    const state = stateOf(context);
    const turn = requiredTurn(state, key, "finishing");
    const recent = [...state.recent, recentTurn(turn)];
    let summary = state.summary;
    if (recent.length > RECENT_TURNS) {
      const evicted = recent.splice(0, recent.length - RECENT_TURNS + 3);
      try {
        summary = await this.services.summarize(summary, evicted, turn.model, signalFor(context, 12_000));
      } catch {
        summary = [summary, ...evicted.map(({ user, assistant }) => `Employee: ${user}\nAssistant: ${assistant}`)]
          .join("\n").slice(-8_000);
      }
    }
    return goTo(CommitArchive, { ...key, summary, recent });
  }
}

// dex:group group-id:history group-label:"History"
// dex:explanation text:"Publish the archive cursor and context together before admitting another answer."
class CommitArchive implements Step<ArchiveReady> {
  getStepType() { return "CommitArchive"; }
  getStepOptions(): StepOptions { return { executeLockAttributes: [conversation.lock()] }; }
  execute(context: Context, input: ArchiveReady): StepDecision {
    const state = stateOf(context);
    const turn = requiredTurn(state, input, "finishing");
    state.archivedThrough += turn.entries.length;
    state.summary = input.summary;
    state.recent = input.recent;
    state.active = undefined;
    conversation.set(context, state);
    if (state.queue.length) return goTo(DispatchMessage, undefined);
    return goTo(WaitForMessage, undefined);
  }
}

export class TravelConversation implements Flow<void> {
  private readonly readTravelTool: ReadTravelTool;
  private readonly applyFinancialTool: ApplyFinancialTool;
  private readonly generateAnswer: GenerateAnswer;
  private readonly archiveTurn: ArchiveTurn;
  private readonly compactContext: CompactContext;
  private readonly waitForMessage = new WaitForMessage();
  private readonly dispatchMessage = new DispatchMessage();
  private readonly commitAnswer = new CommitAnswer();
  private readonly waitForApproval = new WaitForApproval();
  private readonly recordUnknownToolResult = new RecordUnknownToolResult();
  private readonly commitToolResult = new CommitToolResult();
  private readonly failAnswer = new FailAnswer();
  private readonly retryArchive = new RetryArchive();
  private readonly commitArchive = new CommitArchive();

  constructor(services: TravelServices, archive: TranscriptArchive) {
    this.readTravelTool = new ReadTravelTool(services);
    this.applyFinancialTool = new ApplyFinancialTool(services);
    this.generateAnswer = new GenerateAnswer(services);
    this.archiveTurn = new ArchiveTurn(archive);
    this.compactContext = new CompactContext(services);
  }

  getFlowType() { return "TravelConversation"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.waitForMessage).otherSteps(
      this.dispatchMessage, this.generateAnswer, this.commitAnswer, this.readTravelTool,
      this.waitForApproval, this.applyFinancialTool, this.recordUnknownToolResult,
      this.commitToolResult, this.failAnswer, this.archiveTurn, this.retryArchive,
      this.compactContext, this.commitArchive,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [conversation], channels: [messageReady, approvalReady], streams: [liveText] };
  }

  @rpc({ lockAttributes: [conversation.lock()], lockWaitMs: 2_000 })
  sendMessage(context: Context, input: UserMessage): RPCResult<{ accepted: boolean }> {
    const state = stateOf(context);
    if (state.queue.length >= MAX_QUEUE) return { output: { accepted: false } };
    if (!state.active && !state.queue.length) messageReady.publish(context, true);
    state.queue.push(input);
    conversation.set(context, state);
    return { output: { accepted: true } };
  }

  @rpc({ lockAttributes: [conversation.lock()], lockWaitMs: 2_000 })
  setModel(context: Context, input: { model: Model }): RPCResult<{ model: Model }> {
    const state = stateOf(context);
    state.selectedModel = input.model;
    conversation.set(context, state);
    return { output: input };
  }

  @rpc({ lockAttributes: [conversation.lock()], lockWaitMs: 2_000 })
  decideApproval(context: Context, input: {
    approvalId: string; decision: "approve" | "decline";
  }): RPCResult<{ accepted: boolean }> {
    const state = stateOf(context);
    const turn = state.active;
    const approval = turn?.approval;
    if (turn?.phase !== "approval" || turn.stopped || !approval
      || approval.id !== input.approvalId || approval.decision) return { output: { accepted: false } };
    approval.decision = input.decision;
    append(state, turn, { kind: "approval_decision", approvalId: approval.id, decision: input.decision });
    approvalReady.publish(context, true);
    conversation.set(context, state);
    return { output: { accepted: true } };
  }

  @rpc({ lockAttributes: [conversation.lock()], lockWaitMs: 2_000 })
  stopAnswer(context: Context, key: TurnKey): RPCResult<{ stopped: boolean }> {
    const state = stateOf(context);
    const turn = state.active;
    if (turn?.id !== key.turnId || turn.stopped || turn.phase === "finishing") {
      return { output: { stopped: false } };
    }
    turn.stopped = true;
    append(state, turn, { kind: "status", status: "stopped", text: "Answer stopped by the employee." });
    const output = { stopped: true };
    if (turn.phase === "approval" || turn.phase === "financial") {
      if (turn.phase === "approval" && !turn.approval?.decision) approvalReady.publish(context, true);
      conversation.set(context, state);
      return { output };
    }
    turn.phase = "finishing";
    conversation.set(context, state);
    return {
      output, cancelingSteps: [GenerateAnswer, ReadTravelTool],
      nextSteps: [StepMovement.of(ArchiveTurn, key)],
    };
  }
}
