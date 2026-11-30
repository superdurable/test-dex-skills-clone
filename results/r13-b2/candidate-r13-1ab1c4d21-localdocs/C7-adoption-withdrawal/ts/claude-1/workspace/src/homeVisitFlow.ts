import {
  Attribute, StepList, StepMovement, Timer, Wait, declareRPCMethod, forceComplete, goTo,
  gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import type { VisitService } from "./visitService.js";

export interface VisitInput {
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

/** Visit job states: booking | scheduled | stopping | pass | fail | cancelled | timed_out. */
export const TERMINAL_VISIT_STATUSES = ["pass", "fail", "cancelled", "timed_out"] as const;
export function isTerminalVisitStatus(status: string | undefined): boolean {
  return status !== undefined && (TERMINAL_VISIT_STATUSES as readonly string[]).includes(status);
}

export const VISIT_TIMEOUT_MS = 21 * 24 * 60 * 60 * 1000;
const MAX_POLL_INTERVAL_MS = 120_000;

export const visitStatus = new Attribute("visit-status", stringCodec);
export const visitApplication = new Attribute("visit-application", stringCodec);
export const visitStopReason = new Attribute("visit-stop-reason", stringCodec);

export interface StopVisitInput { readonly reason: string }
export interface StopVisitOutput { readonly accepted: boolean; readonly status: string }

const visitInputCodec = jsonCodec<VisitInput>({
  typeName: "VisitInput",
  decode: (value) => {
    const v = value as Partial<VisitInput>;
    if (typeof v.visitNumber !== "string" || v.visitNumber === "") throw new TypeError("invalid VisitInput");
    return v as VisitInput;
  },
});
const pollCodec = jsonCodec<{ intervalMs: number }>();
const stopCodec = jsonCodec<StopVisitInput>();

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Books the visit at the visit service with a reference unique to this run."
class BookVisit implements Step<VisitInput> {
  public readonly inputCodec = visitInputCodec;
  public constructor(private readonly service: VisitService, private readonly poll: () => Step<{ intervalMs: number }>) {}
  public getStepType(): string { return "BookVisit"; }
  public getStepOptions() { return { executeMethodTimeoutMs: 60_000 }; }

  public async execute(context: AsyncContext, input: VisitInput): Promise<StepDecision> {
    // Same reference on every retry of this run; a retried/reopened run (new run ID) books anew.
    const status = await this.service.book({
      reference: `${context.flowId}:${context.runId}`,
      visitNumber: input.visitNumber,
      applicationNumber: input.applicationNumber,
      applicant: input.applicant,
      animal: input.animal,
    }, context.cancellationSignal);
    if (status !== "scheduled") {
      visitStatus.set(context, status);
      return gracefulComplete(status);
    }
    visitStatus.set(context, "scheduled");
    return goTo(this.poll(), { intervalMs: 2_000 });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Checks the visit status at the service until the visit is done."
class PollVisit implements Step<{ intervalMs: number }> {
  public readonly inputCodec = pollCodec;
  public constructor(private readonly service: VisitService) {}
  public getStepType(): string { return "PollVisit"; }
  public getStepOptions() { return { executeMethodTimeoutMs: 60_000 }; }

  public waitFor(_context: Context, input: { intervalMs: number }): Wait {
    return Wait.until(Timer.byDuration(input.intervalMs, "poll-visit"));
  }

  public async execute(context: AsyncContext, input: { intervalMs: number }): Promise<StepDecision> {
    const status = await this.service.status(context.flowId, context.cancellationSignal);
    if (status === "scheduled") {
      return goTo(this, { intervalMs: Math.min(input.intervalMs * 2, MAX_POLL_INTERVAL_MS) });
    }
    visitStatus.set(context, status);
    return gracefulComplete(status);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Cancels the visit at the service so no visitor is sent, then closes the job."
class CancelVisit implements Step<StopVisitInput> {
  public readonly inputCodec = stopCodec;
  public constructor(private readonly service: VisitService) {}
  public getStepType(): string { return "CancelVisit"; }
  public getStepOptions() { return { executeMethodTimeoutMs: 60_000 }; }

  public async execute(context: AsyncContext, _input: StopVisitInput): Promise<StepDecision> {
    // The service keeps a finished visit's result; otherwise it answers cancelled.
    const status = await this.service.cancel(context.flowId, context.cancellationSignal);
    visitStatus.set(context, status === "scheduled" ? "cancelled" : status);
    return gracefulComplete(status);
  }
}

export class HomeVisitFlow implements Flow<VisitInput> {
  private readonly pollVisit: PollVisit;
  private readonly bookVisit: BookVisit;
  private readonly cancelVisit: CancelVisit;

  public constructor(private readonly service: VisitService) {
    this.pollVisit = new PollVisit(service);
    this.bookVisit = new BookVisit(service, () => this.pollVisit);
    this.cancelVisit = new CancelVisit(service);
  }

  public getFlowType(): string { return "HomeVisitFlow"; }

  public getSteps(): StepList<VisitInput> {
    return StepList.startStep(this.bookVisit).otherSteps(this.pollVisit, this.cancelVisit);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitStatus, visitApplication, visitStopReason] };
  }

  /** After 21 days nobody stopped the visit: cancel it at the service and end the job. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const status = await this.service.cancel(context.flowId, context.cancellationSignal);
    const final = status === "pass" || status === "fail" ? status : "timed_out";
    visitStatus.set(context, final);
    return forceComplete(final);
  }

  /** Stops the visit by its visit number: no visitor is sent. Fails with not-found when the job is closed. */
  public stopVisit(context: Context, input: StopVisitInput): RPCResult<StopVisitOutput> {
    const current = visitStatus.get(context) ?? "booking";
    if (isTerminalVisitStatus(current)) return { output: { accepted: false, status: current } };
    if (current === "stopping") return { output: { accepted: true, status: current } };
    visitStatus.set(context, "stopping");
    visitStopReason.set(context, input.reason);
    return {
      output: { accepted: true, status: "stopping" },
      nextSteps: [StepMovement.of(this.cancelVisit, input)],
      cancelingSteps: [this.bookVisit, this.pollVisit],
    };
  }
}
declareRPCMethod(HomeVisitFlow, "stopVisit", { inputCodec: stopCodec });

