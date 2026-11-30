import {
  Attribute,
  IdReusePolicy,
  StepList,
  StepMovement,
  Timer,
  Wait,
  declareRPCMethod,
  goTo,
  gracefulComplete,
  jsonCodec,
  stringCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type Step,
  type StartFlowOptions,
  type StepDecision,
} from "@superdurable/dex";
import { timerMs, type AppConfig } from "./config.js";
import type { VisitService } from "./visit-service.js";

/** Start input of a home visit job. The Flow ID is the visit number. */
export interface VisitInput {
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

export interface PollInput {
  readonly visitNumber: string;
  readonly delayMs: number;
}

export interface StopVisitInput {
  readonly reason?: string;
}

/** Final outcome of a visit job (the Flow's output). */
export type VisitOutcome = "pass" | "fail" | "cancelled" | "timed_out";

export const visitInputCodec = jsonCodec<VisitInput>();
const pollInputCodec = jsonCodec<PollInput>();
const stopInputCodec = jsonCodec<StopVisitInput>();

/**
 * Live status of the job. It is also the lock for the stop RPC:
 * booking | scheduled | stopping | pass | fail | cancelled | timed_out. Unset reads as booking.
 */
export const visitStatus = new Attribute("visit-status", stringCodec);
export const visitApplicationNumber = new Attribute("visit-application-number", stringCodec);
export const visitApplicantAttr = new Attribute("visit-applicant", stringCodec);
export const visitAnimalAttr = new Attribute("visit-animal", stringCodec);

const FINISHED = new Set(["pass", "fail", "cancelled", "timed_out"]);

/** Start options every starter of a home visit uses. The Flow timeout is a backstop. */
export function visitStartOptions(config: AppConfig, requestId?: string): StartFlowOptions {
  return {
    // The job itself ends at visitMaxMs; the Flow timeout (handler policy) is a later backstop.
    timeoutMs: config.visitMaxMs + 60 * 60_000,
    idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
    ...(requestId ? { requestId, ignoreAlreadyStarted: true } : {}),
  };
}

function nextDelay(config: AppConfig, delayMs: number): number {
  return Math.min(delayMs * 2, config.visitPollMaxMs);
}

// dex:group group-id:book group-label:"Book"
// dex:explanation text:"Books the home visit with the visit service, keyed by visit number and run."
class BookVisit implements Step<VisitInput> {
  public readonly inputCodec = visitInputCodec;

  public constructor(
    private readonly service: VisitService,
    private readonly config: AppConfig,
  ) {}

  public getStepType(): string {
    return "BookVisit";
  }

  public async execute(context: AsyncContext, input: VisitInput): Promise<StepDecision> {
    // Stable across retries, new for a retried run of the same visit number.
    const reference = `${context.flowId}:${context.runId}`;
    const status = await this.service.book(
      {
        reference,
        visitNumber: context.flowId,
        applicationNumber: input.applicationNumber,
        applicant: input.applicant,
        animal: input.animal,
      },
      context.cancellationSignal,
    );
    if (input.applicationNumber) visitApplicationNumber.set(context, input.applicationNumber);
    if (input.applicant) visitApplicantAttr.set(context, input.applicant);
    if (input.animal) visitAnimalAttr.set(context, input.animal);
    if (status === "pass" || status === "fail" || status === "cancelled") {
      visitStatus.set(context, status);
      return gracefulComplete(status);
    }
    visitStatus.set(context, "scheduled");
    return goTo(PollVisit, { visitNumber: context.flowId, delayMs: this.config.visitPollFirstMs });
  }
}

// dex:group group-id:wait group-label:"Wait for result"
// dex:explanation text:"Polls the visit service with growing delays until the visit is done, or ends it after the maximum duration."
class PollVisit implements Step<PollInput> {
  public readonly inputCodec = pollInputCodec;

  public constructor(
    private readonly service: VisitService,
    private readonly config: AppConfig,
  ) {}

  public getStepType(): string {
    return "PollVisit";
  }

  public waitFor(context: Context, input: PollInput): Wait {
    const remaining = context.flowStartedAt.getTime() + this.config.visitMaxMs - Date.now();
    return Wait.until(Timer.byDuration(timerMs(Math.min(input.delayMs, remaining)), "visit-poll"));
  }

  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    const expired = Date.now() >= context.flowStartedAt.getTime() + this.config.visitMaxMs;
    if (expired) {
      const outcome = await endAtService(this.service, input.visitNumber, context.cancellationSignal);
      visitStatus.set(context, outcome);
      return gracefulComplete(outcome);
    }
    const status = await this.service.status(input.visitNumber, context.cancellationSignal);
    if (status === "scheduled") {
      return goTo(PollVisit, { visitNumber: input.visitNumber, delayMs: nextDelay(this.config, input.delayMs) });
    }
    visitStatus.set(context, status);
    return gracefulComplete(status);
  }
}

// dex:group group-id:stop group-label:"Stop"
// dex:explanation text:"Cancels the booking at the visit service so no visitor is sent, then closes the job."
class CancelVisit implements Step<string> {
  public readonly inputCodec = stringCodec;

  public constructor(private readonly service: VisitService) {}

  public getStepType(): string {
    return "CancelVisit";
  }

  public async execute(context: AsyncContext, visitNumber: string): Promise<StepDecision> {
    const status = await this.service.cancel(visitNumber, context.cancellationSignal);
    // A visit that was already done keeps its result.
    const outcome: VisitOutcome = status === "scheduled" ? "cancelled" : status;
    visitStatus.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

/** Cancels at the service (idempotent) and reports how the visit ended. */
async function endAtService(service: VisitService, visitNumber: string, signal?: AbortSignal): Promise<VisitOutcome> {
  const status = await service.cancel(visitNumber, signal);
  if (status === "pass" || status === "fail") return status;
  return "timed_out";
}

/**
 * One home visit job. The Flow ID is the visit number, so the visit team and partner shelters
 * look it up, retry (start a new run), and stop it by that number.
 */
export class HomeVisitFlow implements Flow<VisitInput> {
  private readonly bookVisit: BookVisit;
  private readonly pollVisit: PollVisit;
  private readonly cancelVisit: CancelVisit;

  public constructor(
    private readonly service: VisitService,
    config: AppConfig,
  ) {
    this.bookVisit = new BookVisit(service, config);
    this.pollVisit = new PollVisit(service, config);
    this.cancelVisit = new CancelVisit(service);
  }

  public getFlowType(): string {
    return "HomeVisitFlow";
  }

  public getSteps(): StepList<VisitInput> {
    return StepList.startStep(this.bookVisit).otherSteps(this.pollVisit, this.cancelVisit);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitStatus, visitApplicationNumber, visitApplicantAttr, visitAnimalAttr] };
  }

  /** Backstop when the Flow timeout fires: cancel at the service and end. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const outcome = await endAtService(this.service, context.flowId, context.cancellationSignal);
    visitStatus.set(context, outcome);
    return gracefulComplete(outcome);
  }

  /**
   * Stops the visit: no visitor is sent. Answers "stopping" when the stop is under way (also on a
   * repeated call) and "finished" when the visit already has its result.
   */
  public stopVisit(context: Context, _input: StopVisitInput): RPCResult<string> {
    const status = visitStatus.get(context) ?? "booking";
    if (FINISHED.has(status)) return { output: "finished" };
    if (status === "stopping") return { output: "stopping" };
    visitStatus.set(context, "stopping");
    return {
      output: "stopping",
      cancelingSteps: [BookVisit, PollVisit],
      nextSteps: [StepMovement.of(this.cancelVisit, context.flowId)],
    };
  }
}

declareRPCMethod(HomeVisitFlow, "stopVisit", {
  inputCodec: stopInputCodec,
  outputCodec: stringCodec,
  lockAttributes: [visitStatus.lock()],
});
