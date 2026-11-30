import {
  Attribute,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  FlowTimeoutPolicy,
  ExecuteFailure,
  IdReusePolicy,
  StepList,
  gracefulComplete,
  goTo,
  jsonCodec,
  type AsyncContext,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { FIELDWORK_LIMIT_MS, type FieldworkInput, type FieldworkOutcome } from "./model.js";
import { PanelFieldworkFailedError, type PanelService } from "./services.js";
import { requireClient, type Wiring } from "./wiring.js";

const fieldworkInputCodec = jsonCodec<FieldworkInput>();
const outcomeCodec = jsonCodec<FieldworkOutcome>();

export const fieldworkOutcome = new Attribute("fieldwork-outcome", outcomeCodec);

const POLL_INTERVAL_MS = 60 * 60 * 1000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Ask the panel service until the panel has ended its fieldwork, then record the response count."
class RunFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public constructor(private readonly panels: PanelService) {}

  public getStepType(): string {
    return "RunFieldwork";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: FIELDWORK_LIMIT_MS,
      heartbeatTimeoutMs: 2 * POLL_INTERVAL_MS,
      executeRetry: { maximumAttempts: 5, totalDurationMs: FIELDWORK_LIMIT_MS },
      executeFailure: ExecuteFailure.proceedTo(RecordFieldworkFailure),
    };
  }

  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    // Polling: short calls with heartbeats. A stop or the 30-day limit cancels this attempt.
    while (!context.cancellationSignal.aborted) {
      try {
        const progress = await this.panels.checkFieldwork(input.panel, input.fieldworkNumber);
        if (progress.state === "ended") {
          fieldworkOutcome.set(context, { kind: "responses", count: progress.responseCount });
          return goTo(ReportFieldworkOutcome, input);
        }
      } catch (failure: unknown) {
        if (failure instanceof PanelFieldworkFailedError) {
          fieldworkOutcome.set(context, { kind: "failed", reason: failure.message });
          return goTo(ReportFieldworkOutcome, input);
        }
        throw failure;
      }
      await context.recordHeartbeat(input.fieldworkNumber);
      await sleep(POLL_INTERVAL_MS, context.cancellationSignal);
    }
    throw new Error("fieldwork attempt canceled");
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Record that fieldwork failed after the panel service kept erroring."
class RecordFieldworkFailure implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public getStepType(): string {
    return "RecordFieldworkFailure";
  }

  public execute(context: Context, input: FieldworkInput): StepDecision {
    fieldworkOutcome.set(context, { kind: "failed", reason: context.recoveryError?.detail ?? "panel service unavailable" });
    return goTo(ReportFieldworkOutcome, input);
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Send the recorded outcome to the study that started this fieldwork, if any, then finish."
class ReportFieldworkOutcome implements Step<FieldworkInput> {
  public readonly inputCodec = fieldworkInputCodec;

  public constructor(private readonly wiring: Wiring) {}

  public getStepType(): string {
    return "ReportFieldworkOutcome";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 10, totalDurationMs: 60 * 60_000 },
    };
  }

  public async execute(context: Context, input: FieldworkInput): Promise<StepDecision> {
    const outcome = fieldworkOutcome.get(context);
    if (input.reportToStudyFlowId && this.wiring.studyFlow && outcome) {
      try {
        await requireClient(this.wiring).invokeRPC(this.wiring.studyFlow.recordFieldworkOutcome, input.reportToStudyFlowId, {
          fieldworkNumber: input.fieldworkNumber,
          outcome,
        });
      } catch (failure: unknown) {
        // A closed study needs no report; it reconciles from this Flow's stored state.
        if (!(failure instanceof FlowNotActiveOrNotFoundError) && !(failure instanceof FlowClosingError) && !(failure instanceof FlowNotFoundError)) {
          throw failure;
        }
      }
    }
    return gracefulComplete(outcome);
  }
}

/** One fieldwork on one panel, tracked, retried, and stopped by its own fieldwork number (its Flow ID). */
export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly runFieldwork: RunFieldwork;
  private readonly recordFieldworkFailure = new RecordFieldworkFailure();
  private readonly reportFieldworkOutcome: ReportFieldworkOutcome;

  public constructor(panels: PanelService, wiring: Wiring) {
    this.runFieldwork = new RunFieldwork(panels);
    this.reportFieldworkOutcome = new ReportFieldworkOutcome(wiring);
  }

  public getFlowType(): string {
    return "FieldworkFlow";
  }

  public getSteps(): StepList<FieldworkInput> {
    return StepList.startStep(this.runFieldwork).otherSteps(this.recordFieldworkFailure, this.reportFieldworkOutcome);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkOutcome] };
  }

  /** Read by the study's reconciliation and by the fieldwork team. */
  public readonly outcome = fieldworkOutcome;
}

/**
 * The one way to start fieldwork, used by studies and by other teams.
 * Stable Flow ID (the fieldwork number) and Request ID make a repeated start harmless.
 * Retry of a failed or stopped fieldwork reuses the number with a new request ID.
 */
export async function startFieldwork(
  client: Client,
  flow: FieldworkFlow,
  input: FieldworkInput,
  retryNumber = 0,
): Promise<string> {
  try {
    return await client.startFlow(flow, input.fieldworkNumber, input, {
      requestId: retryNumber === 0 ? `start:${input.fieldworkNumber}` : `retry-${retryNumber}:${input.fieldworkNumber}`,
      idReusePolicy: retryNumber === 0 ? IdReusePolicy.DISALLOW : IdReusePolicy.ALLOW_IF_NOT_RUNNING,
      ignoreAlreadyStarted: retryNumber === 0,
      timeoutMs: FIELDWORK_LIMIT_MS,
      timeoutPolicy: FlowTimeoutPolicy.FAIL,
    });
  } catch (failure: unknown) {
    if (retryNumber === 0 && failure instanceof FlowAlreadyStartedError) return "";
    throw failure;
  }
}
