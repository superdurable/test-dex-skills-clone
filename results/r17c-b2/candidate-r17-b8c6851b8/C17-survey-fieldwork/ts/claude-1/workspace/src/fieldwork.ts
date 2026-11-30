import {
  Attribute, Channel, declareRPCMethod, ExecuteFailure, Flow, StepList, StepRef, Timer, Wait,
  forceComplete, goTo, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { panel } from "./panel.js";

export interface FieldworkRequest {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
}

export interface FieldworkOutcome {
  readonly status: "completed" | "failed" | "stopped";
  readonly responseCount?: number;
  readonly reason?: string;
}

interface AwaitInput {
  readonly request: FieldworkRequest;
  readonly intervalMs: number;
}

export const FIELDWORK_LIMIT_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_TOTAL_MS = FIELDWORK_LIMIT_MS + 24 * 60 * 60 * 1000; // never gives up before the 30-day limit
const FIRST_POLL_MS = 2_000;
const MAX_POLL_MS = 5 * 60_000;

export const fieldworkDetails = new Attribute("fieldwork-details", jsonCodec<FieldworkRequest>());
export const fieldworkOutcome = new Attribute("fieldwork-outcome", jsonCodec<FieldworkOutcome>());
const stopReasonAttr = new Attribute("fieldwork-stop-reason", stringCodec);
const stopChannel = new Channel("fieldwork-stop", stringCodec);

const requestCodec = jsonCodec<FieldworkRequest>();
const awaitCodec = jsonCodec<AwaitInput>();

/** Reference for the panel start: stable across retries of one run, new for each new run. */
function panelReference(context: Context): string {
  return `${context.flowId}:${context.runId}`;
}

function outcomeOf(status: Awaited<ReturnType<typeof panel.status>>, reason?: string): FieldworkOutcome | undefined {
  switch (status.status) {
    case "running":
      return undefined;
    case "completed":
      return { status: "completed", responseCount: status.response_count ?? 0 };
    case "failed":
      return { status: "failed", reason: reason ?? "fieldwork failed" };
    default:
      return { status: "stopped", reason };
  }
}

const retryForever: StepOptions = { executeRetry: { totalDurationMs: RETRY_TOTAL_MS } };

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Starts the fieldwork on the panel service with a reference stable for this run."
class StartFieldwork implements Step<FieldworkRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "StartFieldwork";
  }
  public getStepOptions(): StepOptions {
    return { ...retryForever, executeFailure: ExecuteFailure.proceedTo(new StepRef("FailFieldwork")) };
  }
  public async execute(context: AsyncContext, request: FieldworkRequest): Promise<StepDecision> {
    await panel.start(
      context.cancellationSignal, panelReference(context), request.fieldworkNumber, request.panelId, request.questionnaire,
    );
    return goTo(AwaitFieldwork, { request, intervalMs: FIRST_POLL_MS });
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Watches the panel until the fieldwork ends or a stop is requested, then records the outcome."
class AwaitFieldwork implements Step<AwaitInput> {
  public readonly inputCodec = awaitCodec;
  public getStepType(): string {
    return "AwaitFieldwork";
  }
  public getStepOptions(): StepOptions {
    return retryForever;
  }
  public waitFor(_context: Context, input: AwaitInput): Wait {
    return Wait.anyOf(stopChannel.forOne(), Timer.byDuration(input.intervalMs, "poll"));
  }
  public async execute(context: AsyncContext, input: AwaitInput): Promise<StepDecision> {
    const signal = context.cancellationSignal;
    const fw = input.request.fieldworkNumber;
    const [stopMessage] = stopChannel.results(context);
    let stopReason = stopReasonAttr.get(context);
    if (stopMessage !== undefined && stopReason === undefined) {
      stopReason = stopMessage;
      stopReasonAttr.set(context, stopReason);
    }
    // Stopping is idempotent at the panel service, so repeat it until the status shows the end.
    if (stopReason !== undefined) await panel.stop(signal, fw);
    const status = await panel.status(signal, fw);
    const outcome = outcomeOf(status, stopReason);
    if (outcome === undefined) {
      const next = stopMessage !== undefined ? FIRST_POLL_MS : Math.min(Math.ceil((input.intervalMs * 1.5) / 1000) * 1000, MAX_POLL_MS);
      return goTo(AwaitFieldwork, { request: input.request, intervalMs: next });
    }
    fieldworkOutcome.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Records a failed outcome when the fieldwork could not be started, stopping any partial start."
class FailFieldwork implements Step<FieldworkRequest> {
  public readonly inputCodec = requestCodec;
  public getStepType(): string {
    return "FailFieldwork";
  }
  public async execute(context: AsyncContext, request: FieldworkRequest): Promise<StepDecision> {
    await panel.stop(context.cancellationSignal, request.fieldworkNumber);
    const outcome: FieldworkOutcome = { status: "failed", reason: context.recoveryError?.detail ?? "fieldwork could not be started" };
    fieldworkOutcome.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

/** One tracked fieldwork job on one panel. The Flow ID is the fieldwork number. */
export class FieldworkFlow implements Flow<FieldworkRequest> {
  private readonly startFieldwork = new StartFieldwork();
  private readonly awaitFieldwork = new AwaitFieldwork();
  private readonly failFieldwork = new FailFieldwork();

  public getFlowType(): string {
    return "FieldworkFlow";
  }
  public getSteps(): StepList<FieldworkRequest> {
    return StepList.startStep(this.startFieldwork).otherSteps(this.awaitFieldwork, this.failFieldwork);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkDetails, fieldworkOutcome, stopReasonAttr], channels: [stopChannel] };
  }

  /** The fieldwork's own 30-day limit: stop the panel (ends payments) and record what the panel reports. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const details = fieldworkDetails.get(context);
    if (details === undefined) throw new Error("fieldwork details missing");
    const signal = context.cancellationSignal;
    await panel.stop(signal, details.fieldworkNumber);
    const status = await panel.status(signal, details.fieldworkNumber);
    const outcome = outcomeOf(status, "30-day limit reached") ?? { status: "stopped" as const, reason: "30-day limit reached" };
    fieldworkOutcome.set(context, outcome);
    return forceComplete(outcome);
  }

  /** Stops the fieldwork by its number: the panel stop happens in the Flow's own Step. */
  public requestStop(context: Context, reason: string): void {
    stopChannel.publish(context, reason || "stop requested");
  }
}

declareRPCMethod(FieldworkFlow, "requestStop", { inputCodec: stringCodec });
