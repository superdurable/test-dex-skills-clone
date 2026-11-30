import { createHash } from "node:crypto";
import {
  Attribute, Channel, ExecuteFailure, IdReusePolicy, InitialAttribute, StepList, Timer, Wait,
  deadEnd, declareRPCMethod, forceComplete, goTo, jsonCodec, voidCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema,
  type RPCResult, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { type FieldworkInput, type PanelStatus, PanelService } from "./panel-service.js";

export const FIELDWORK_LIMIT_MS = 30 * 24 * 60 * 60 * 1_000;

export type StopReason = "operator" | "quick_study" | "deadline" | "start_error" | "provider";
export type FieldworkOutcome =
  | { status: "completed"; responseCount: number }
  | { status: "failed"; reason: "panel_failure" | "identity_conflict" | "run_unavailable" }
  | { status: "stopped"; reason: StopReason };

type FieldworkProgress = { status: "starting" | "running" | "stopping" };
interface FieldworkJob extends FieldworkInput {
  firstRunId?: string;
}
export interface FieldworkState {
  job: FieldworkJob;
  runId: string;
  firstRunId: string;
  deadlineAt: string;
  status: FieldworkProgress | FieldworkOutcome;
  stopRequested?: StopReason;
}

const job = new Attribute("job", jsonCodec<FieldworkJob>());
const status = new Attribute("status", jsonCodec<FieldworkProgress | FieldworkOutcome>());
const stopRequested = new Attribute("stop-requested", jsonCodec<{ reason: StopReason }>());
const deadlineFired = new Attribute("deadline-fired", jsonCodec<{ fired: true }>());
const wake = new Channel("stop-wake", jsonCodec<{ stop: true }>());

export const fieldworkFlowId = (number: string): string => `fieldwork-${createHash("sha256").update(number).digest("hex")}`;

export function startFieldwork(
  client: Client, flow: Fieldwork, input: FieldworkJob, requestId: string, retry = false,
): Promise<string> {
  return client.startFlow(flow, fieldworkFlowId(input.fieldworkNumber), undefined, {
    attributes: [InitialAttribute.of(job, input), InitialAttribute.of(status, { status: "starting" })],
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: retry ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
    timeoutMs: FIELDWORK_LIMIT_MS,
  });
}

export function ended(value: FieldworkState["status"]): value is FieldworkOutcome {
  return value.status === "completed" || value.status === "failed" || value.status === "stopped";
}

function fieldworkJob(context: Context): FieldworkJob {
  const value = job.get(context);
  if (!value) throw new Error("Fieldwork job is missing");
  return value;
}

function deadlineAt(context: Context): number {
  return context.flowStartedAt.getTime() + FIELDWORK_LIMIT_MS;
}

function stopReason(context: Context): StopReason | undefined {
  if (deadlineFired.get(context) || Date.now() >= deadlineAt(context)) return "deadline";
  return stopRequested.get(context)?.reason;
}

function outcome(result: PanelStatus, reason: StopReason): FieldworkOutcome | undefined {
  switch (result.status) {
    case "completed": return result;
    case "failed": return { status: "failed", reason: "panel_failure" };
    case "stopped": return { status: "stopped", reason };
    case "running": return undefined;
  }
}

interface StopInput {
  reason: StopReason;
  startAcknowledged: boolean;
}

// dex:group group-id:launch group-label:"Launch"
// dex:explanation text:"Start or join panel fieldwork with an idempotent reference."
class StartPanel implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly panel: PanelService) {}
  getStepType() { return "StartPanel"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 3, maximumIntervalMs: 2_000 },
      executeFailure: ExecuteFailure.proceedTo(RecoverStart),
    };
  }

  async execute(context: AsyncContext, _input: void): Promise<StepDecision> {
    const reason = stopReason(context);
    if (reason) {
      status.set(context, { status: "stopping" });
      return goTo(StopPanel, { reason, startAcknowledged: false });
    }
    await this.panel.start(fieldworkJob(context), context.runId, context.cancellationSignal);
    status.set(context, { status: "running" });
    return goTo(PollPanel, undefined);
  }
}

// dex:group group-id:launch group-label:"Launch"
// dex:explanation text:"Reconcile a panel start whose outcome could not be confirmed."
class RecoverStart implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "RecoverStart"; }

  execute(context: Context): StepDecision {
    status.set(context, { status: "stopping" });
    return goTo(StopPanel, { reason: stopReason(context) ?? "start_error", startAcknowledged: false });
  }
}

// dex:group group-id:monitor group-label:"Monitor"
// dex:explanation text:"Check the panel's result or act on a pending stop."
class PollPanel implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly panel: PanelService, private readonly intervalMs: number) {}
  getStepType() { return "PollPanel"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 15_000,
      executeRetry: { maximumAttempts: 2 },
      executeFailure: ExecuteFailure.proceedTo(ResumePolling),
    };
  }

  waitFor(context: Context): Wait {
    return Wait.anyOf(
      wake.forOne(),
      Timer.byDuration(stopReason(context) ? 0 : this.intervalMs, "panel-status"),
    );
  }

  async execute(context: AsyncContext, _input: void): Promise<StepDecision> {
    const reason = stopReason(context);
    if (reason) {
      status.set(context, { status: "stopping" });
      return goTo(StopPanel, { reason, startAcknowledged: true });
    }
    const result = await this.panel.status(fieldworkJob(context).fieldworkNumber, context.cancellationSignal);
    const terminal = outcome(result, "provider");
    if (terminal) {
      status.set(context, terminal);
      return forceComplete(terminal);
    }
    return goTo(PollPanel, undefined);
  }
}

// dex:group group-id:monitor group-label:"Monitor"
// dex:explanation text:"Schedule another poll after a temporary failure to read the panel."
class ResumePolling implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "ResumePolling"; }

  execute(): StepDecision {
    return goTo(PollPanel, undefined);
  }
}

// dex:group group-id:stop group-label:"Stop payments"
// dex:explanation text:"Stop the provider job and confirm its terminal outcome."
class StopPanel implements Step<StopInput> {
  constructor(private readonly panel: PanelService) {}
  getStepType() { return "StopPanel"; }
  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 40_000,
      executeRetry: { maximumAttempts: 4 },
      executeFailure: ExecuteFailure.proceedTo(RetryStop),
    };
  }

  async execute(context: AsyncContext, input: StopInput): Promise<StepDecision> {
    const spec = fieldworkJob(context);
    const signal = context.cancellationSignal;
    let result = await this.panel.stop(spec.fieldworkNumber, signal);
    if (!input.startAcknowledged) {
      // Consume any pre-start stop using the original reference before allowing a retry run.
      await this.panel.start(spec, context.runId, signal);
      result = await this.panel.status(spec.fieldworkNumber, signal);
      if (result.status === "running") result = await this.panel.stop(spec.fieldworkNumber, signal);
    }
    const terminal = outcome(result, input.reason);
    if (!terminal) throw new Error("Panel service has not confirmed a terminal status");
    status.set(context, terminal);
    return forceComplete(terminal);
  }
}

// dex:group group-id:stop group-label:"Stop payments"
// dex:explanation text:"Wait before retrying an unconfirmed provider stop."
class RetryStop implements Step<StopInput> {
  getStepType() { return "RetryStop"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(30_000, "retry-stop"));
  }

  execute(_context: Context, input: StopInput): StepDecision {
    return goTo(StopPanel, input);
  }
}

export class Fieldwork implements Flow<void> {
  private readonly startPanel: StartPanel;
  private readonly pollPanel: PollPanel;
  private readonly stopPanel: StopPanel;
  private readonly recoverStart = new RecoverStart();
  private readonly resumePolling = new ResumePolling();
  private readonly retryStop = new RetryStop();

  constructor(panel: PanelService, pollIntervalMs: number) {
    this.startPanel = new StartPanel(panel);
    this.pollPanel = new PollPanel(panel, pollIntervalMs);
    this.stopPanel = new StopPanel(panel);
  }

  getFlowType() { return "Fieldwork"; }

  getSteps(): StepList<void> {
    return StepList.startStep(this.startPanel).otherSteps(
      this.pollPanel, this.stopPanel, this.recoverStart, this.resumePolling, this.retryStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [job, status, stopRequested, deadlineFired], channels: [wake] };
  }

  handleTimeout(context: AsyncContext): StepDecision {
    deadlineFired.set(context, { fired: true });
    wake.publish(context, { stop: true });
    return deadEnd();
  }

  getState(context: Context): RPCResult<FieldworkState> {
    const spec = fieldworkJob(context);
    return {
      output: {
        job: spec,
        runId: context.runId,
        firstRunId: spec.firstRunId ?? context.runId,
        deadlineAt: new Date(deadlineAt(context)).toISOString(),
        status: status.get(context) ?? { status: "starting" },
        stopRequested: deadlineFired.get(context) ? "deadline" : stopRequested.get(context)?.reason,
      },
    };
  }

  requestStop(context: Context, input: { reason: "operator" | "quick_study" }): RPCResult<{ accepted: boolean }> {
    const current = status.get(context);
    if (current && ended(current)) return { output: { accepted: false } };
    if (!stopRequested.get(context)) {
      stopRequested.set(context, input);
      wake.publish(context, { stop: true });
    }
    return { output: { accepted: true } };
  }
}

declareRPCMethod(Fieldwork, "getState", {});
declareRPCMethod(Fieldwork, "requestStop", { lockAttributes: [stopRequested.lock()] });
