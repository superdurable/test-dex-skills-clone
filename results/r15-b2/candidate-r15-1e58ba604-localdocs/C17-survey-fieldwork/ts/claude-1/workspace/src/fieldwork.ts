import {
  Attribute, Channel, StepList, Timer, Wait, forceComplete, gracefulComplete, goTo, stringCodec, declareRPCMethod,
  FlowTimeoutPolicy, IdReusePolicy,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StartFlowOptions,
} from "@superdurable/dex";
import { panel, type PanelStatus } from "./panel.js";
import {
  THIRTY_DAYS_MS, fieldworkInputCodec, outcomeCodec, outcomeWithStudyCodec,
  type FieldworkInput, type FieldworkOutcome, type OutcomeWithStudy,
} from "./types.js";

export const fieldworkStatus = new Attribute("fieldwork-status", stringCodec);
export const fieldworkOutcome = new Attribute("fieldwork-outcome", outcomeCodec);
export const fieldworkInput = new Attribute("fieldwork-input", fieldworkInputCodec);
const stopRequests = new Channel("stop-requests", stringCodec);

const POLL_SECONDS = 20;

/** Start options every starter of fieldwork must use: it ends on its own after 30 days. */
export function fieldworkStartOptions(requestId: string): StartFlowOptions {
  return {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING, // a retry starts a new run once the previous one ended
    timeoutMs: THIRTY_DAYS_MS,
    timeoutPolicy: FlowTimeoutPolicy.HANDLER,
    timeoutHandlerOptions: { methodTimeoutMs: 60_000, heartbeatTimeoutMs: 120_000 },
  };
}

function outcomeFrom(input: FieldworkInput, status: PanelStatus, stoppedByUs: boolean): FieldworkOutcome {
  const base = { fieldworkNumber: input.fieldworkNumber, panelId: input.panelId };
  switch (status.status) {
    case "completed": return { ...base, status: "completed", responseCount: status.responseCount ?? 0 };
    case "failed": return { ...base, status: "failed" };
    case "stopped": return { ...base, status: "stopped" };
    default: return { ...base, status: stoppedByUs ? "stopped" : "failed" };
  }
}

class StartPanelFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;
  public getStepType(): string { return "StartPanelFieldwork"; }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    fieldworkInput.set(context, input);
    fieldworkStatus.set(context, "running");
    // The reference is stable across retries of this Step and differs per run, so a retried run starts again.
    await panel.start(`${context.flowId}:${context.runId}`, input.fieldworkNumber, input.panelId, input.questionnaire, context.cancellationSignal);
    return goTo(PollPanelFieldwork, input);
  }
}

class PollPanelFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;
  public getStepType(): string { return "PollPanelFieldwork"; }
  public waitFor(_context: Context, _input: FieldworkInput): Wait {
    return Wait.anyOf(stopRequests.forOne("stop"), Timer.byDuration(POLL_SECONDS * 1000, "poll"));
  }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    const stopRequested = stopRequests.results(context).length > 0;
    const status = stopRequested
      ? await panel.stop(input.fieldworkNumber, context.cancellationSignal) // no-op at the panel if already ended
      : await panel.status(input.fieldworkNumber, context.cancellationSignal);
    if (status.status === "running") {
      if (!stopRequested) return goTo(PollPanelFieldwork, input);
      throw new Error("panel still reports running after stop"); // retry the stop
    }
    const outcome = outcomeFrom(input, status, stopRequested);
    fieldworkStatus.set(context, outcome.status);
    fieldworkOutcome.set(context, outcome);
    return goTo(ReportOutcome, { outcome, studyFlowId: input.studyFlowId });
  }
}

class ReportOutcome implements Step<OutcomeWithStudy> {
  public readonly inputCodec = outcomeWithStudyCodec;
  public constructor(private readonly report: (studyFlowId: string, outcome: FieldworkOutcome) => Promise<void>) {}
  public getStepType(): string { return "ReportOutcome"; }
  public async execute(_context: AsyncContext, input: OutcomeWithStudy): Promise<StepDecision> {
    if (input.studyFlowId) {
      try { await this.report(input.studyFlowId, input.outcome); } catch { /* fast path only; the study also reconciles from run status */ }
    }
    return gracefulComplete(input.outcome);
  }
}

export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly start = new StartPanelFieldwork();
  private readonly poll = new PollPanelFieldwork();
  private readonly reportStep: ReportOutcome;
  public constructor(report: (studyFlowId: string, outcome: FieldworkOutcome) => Promise<void>) {
    this.reportStep = new ReportOutcome(report);
  }
  public getFlowType(): string { return "FieldworkFlow"; }
  public getSteps(): StepList<FieldworkInput> {
    return StepList.startStep(this.start).otherSteps(this.poll, this.reportStep);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkStatus, fieldworkOutcome, fieldworkInput], channels: [stopRequests] };
  }

  /** 30-day limit: end the panel fieldwork (stops payments) and close. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const input = fieldworkInput.get(context);
    const status = await panel.stop(context.flowId, context.cancellationSignal);
    const fallback: FieldworkInput = input ?? { fieldworkNumber: context.flowId, panelId: "", questionnaire: "" };
    const base = outcomeFrom(fallback, status, true);
    const outcome: FieldworkOutcome = base.status === "stopped" ? { ...base, status: "timed_out" } : base;
    fieldworkStatus.set(context, outcome.status);
    fieldworkOutcome.set(context, outcome);
    return forceComplete(outcome);
  }

  /** Stops this fieldwork by its fieldwork number (the Flow ID). */
  public requestStop(context: Context, reason: string): void {
    stopRequests.publish(context, reason || "stop");
  }
}
declareRPCMethod(FieldworkFlow, "requestStop", { inputCodec: stringCodec });
