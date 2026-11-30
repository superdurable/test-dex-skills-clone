import {
  Attribute,
  Channel,
  ExecuteFailure,
  StepList,
  StepRef,
  Timer,
  Wait,
  declareRPCMethod,
  forceComplete,
  goTo,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { panel, type PanelStatus } from "./panel.js";

export const FIELDWORK_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface FieldworkInput {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
  readonly polls: number;
}

export interface FieldworkDetails {
  readonly panelId: string;
  readonly questionnaire: string;
}

/** How a fieldwork run ended. `completed` has a response count; the others are failures of one kind or another. */
export interface FieldworkOutcome {
  readonly status: "completed" | "failed" | "stopped" | "timed_out";
  readonly responseCount?: number;
  readonly detail?: string;
}

function decodeObject<T>(typeName: string, check: (v: any) => boolean) {
  return jsonCodec<T>({
    typeName,
    decode: (value) => {
      if (typeof value !== "object" || value === null || !check(value)) throw new TypeError(`invalid ${typeName}`);
      return value as T;
    },
  });
}

const inputCodec = decodeObject<FieldworkInput>(
  "FieldworkInput",
  (v) => typeof v.fieldworkNumber === "string" && typeof v.panelId === "string" && typeof v.questionnaire === "string",
);
const detailsCodec = decodeObject<FieldworkDetails>(
  "FieldworkDetails",
  (v) => typeof v.panelId === "string" && typeof v.questionnaire === "string",
);
const outcomeCodec = decodeObject<FieldworkOutcome>("FieldworkOutcome", (v) => typeof v.status === "string");

export const fieldworkDetails = new Attribute("fieldwork-details", detailsCodec);
export const fieldworkOutcome = new Attribute("fieldwork-outcome", outcomeCodec);
export const fieldworkPhase = new Attribute("fieldwork-phase", stringCodec);
const stopRequests = new Channel("stop-requests", stringCodec);

function outcomeOf(status: PanelStatus): FieldworkOutcome | undefined {
  switch (status.status) {
    case "completed":
      return { status: "completed", responseCount: status.responseCount };
    case "failed":
      return { status: "failed", detail: "panel reported failure" };
    case "stopped":
      return { status: "stopped" };
    default:
      return undefined;
  }
}

function pollDelayMs(polls: number): number {
  return Math.min(120, 2 ** Math.min(polls, 7)) * 1000;
}

const RETRY = { initialIntervalMs: 1000, maximumIntervalMs: 60_000, totalDurationMs: 60 * 60 * 1000 };

function record(context: Context, outcome: FieldworkOutcome): void {
  fieldworkOutcome.set(context, outcome);
  fieldworkPhase.set(context, "ended");
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Starts the fieldwork on the panel service, once per run."
class StartPanelFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string {
    return "StartPanelFieldwork";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: RETRY,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailFieldwork")),
    };
  }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    // Reference is stable across retries of this Step and unique per run (a retry of the fieldwork is a new run).
    const status = await panel.start(
      {
        reference: `${input.fieldworkNumber}:${context.runId}`,
        fieldworkNumber: input.fieldworkNumber,
        panelId: input.panelId,
        questionnaire: input.questionnaire,
      },
      context.cancellationSignal,
    );
    fieldworkPhase.set(context, "running");
    const outcome = outcomeOf(status);
    if (outcome) {
      record(context, outcome);
      return forceComplete(outcome.status);
    }
    return goTo(new StepRef("PollFieldwork"), { ...input, polls: 0 });
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Waits for a stop request or the next poll, then reads the panel status until fieldwork ends."
class PollFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string {
    return "PollFieldwork";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      heartbeatTimeoutMs: 60_000,
      executeRetry: RETRY,
      executeFailure: ExecuteFailure.proceedTo(new StepRef("FailFieldwork")),
    };
  }
  public waitFor(_context: Context, input: FieldworkInput): Wait {
    return Wait.anyOf(stopRequests.forOne(), Timer.byDuration(pollDelayMs(input.polls), "poll"));
  }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    const stopRequested = stopRequests.results(context).length > 0;
    if (stopRequested) {
      // Idempotent at the panel; a stop of ended fieldwork changes nothing. The status read shows what really happened.
      await panel.stop(input.fieldworkNumber, context.cancellationSignal);
    }
    const status = await panel.status(input.fieldworkNumber, context.cancellationSignal);
    const outcome = outcomeOf(status);
    if (outcome) {
      record(context, outcome);
      return forceComplete(outcome.status);
    }
    if (stopRequested) {
      // The panel still says running right after a stop: look again soon without waiting for a new request.
      return goTo(new StepRef("PollFieldwork"), { ...input, polls: 0 });
    }
    return goTo(new StepRef("PollFieldwork"), { ...input, polls: input.polls + 1 });
  }
}

// dex:group group-id:fieldwork group-label:"Fieldwork"
// dex:explanation text:"Recovery: stops the panel fieldwork so it stops paying, and records the failure."
class FailFieldwork implements Step<FieldworkInput> {
  public readonly inputCodec = inputCodec;
  public getStepType(): string {
    return "FailFieldwork";
  }
  public getStepOptions(): StepOptions {
    return { executeMethodTimeoutMs: 60_000, heartbeatTimeoutMs: 60_000, executeRetry: RETRY };
  }
  public async execute(context: AsyncContext, input: FieldworkInput): Promise<StepDecision> {
    let detail = context.recoveryError?.detail ?? "fieldwork could not be run";
    try {
      const stopped = await panel.stop(input.fieldworkNumber, context.cancellationSignal);
      const outcome = outcomeOf(stopped);
      if (outcome && outcome.status !== "stopped") {
        record(context, outcome);
        return forceComplete(outcome.status);
      }
    } catch (error) {
      detail += ` (stop at panel failed: ${(error as Error).message})`;
    }
    record(context, { status: "failed", detail });
    return forceComplete("failed");
  }
}

export class FieldworkFlow implements Flow<FieldworkInput> {
  private readonly start = new StartPanelFieldwork();
  private readonly poll = new PollFieldwork();
  private readonly fail = new FailFieldwork();

  public getFlowType(): string {
    return "FieldworkFlow";
  }

  public getSteps(): StepList<FieldworkInput> {
    return StepList.startStep(this.start).otherSteps(this.poll, this.fail);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [fieldworkDetails, fieldworkOutcome, fieldworkPhase], channels: [stopRequests] };
  }

  /** RPC: asks the fieldwork to stop. The Flow stops the panel fieldwork itself, then records `stopped`. */
  public stopFieldwork(context: Context, reason: string): RPCResult<void> {
    stopRequests.publish(context, reason);
    return { output: undefined };
  }

  /** Hits the 30-day limit: ends the panel fieldwork so it stops paying, then records the outcome. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const fieldworkNumber = context.flowId;
    const stopped = await panel.stop(fieldworkNumber, context.cancellationSignal);
    const natural = outcomeOf(stopped);
    if (natural && natural.status !== "stopped") {
      record(context, natural);
    } else {
      record(context, { status: "timed_out", detail: "fieldwork reached its 30-day limit" });
    }
    return forceComplete("timed_out");
  }
}

declareRPCMethod(FieldworkFlow, "stopFieldwork", { inputCodec: stringCodec });
