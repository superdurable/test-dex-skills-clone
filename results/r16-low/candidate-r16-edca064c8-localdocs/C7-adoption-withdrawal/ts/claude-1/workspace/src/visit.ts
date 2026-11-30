import {
  Attribute, StepList, StepMovement, Wait, Timer, goTo, forceComplete, gracefulComplete,
  FlowNotActiveOrNotFoundError, FlowClosingError, jsonCodec, stringCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult,
  type Step, type StepDecision, rpc,
} from "@superdurable/dex";
import type { AdoptionFlow } from "./adoption.js";
import { VisitService } from "./visit-service.js";

/** A home visit job. The Flow ID is the visit number. */
export interface VisitJob {
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
  /** Flow ID of the adoption application to notify; absent for visits started directly by partners. */
  readonly reportTo?: string;
}

export const VISIT_LIMIT_MS = 21 * 24 * 60 * 60 * 1000;

export const visitJobCodec = jsonCodec<VisitJob>({
  typeName: "VisitJob",
  decode: (value) => {
    const v = (value ?? {}) as Record<string, unknown>;
    const s = (x: unknown) => (typeof x === "string" ? x : undefined);
    return { applicationNumber: s(v.applicationNumber), applicant: s(v.applicant), animal: s(v.animal), reportTo: s(v.reportTo) };
  },
});

export const visitJob = new Attribute("visit-job", visitJobCodec);
/** pass | fail | cancelled | timed_out. Absent while the visit is going. */
export const visitOutcome = new Attribute("visit-outcome", stringCodec);

interface PollInput { readonly job: VisitJob; readonly attempt: number }
interface FinishInput { readonly job: VisitJob; readonly outcome: string }
const pollCodec = jsonCodec<PollInput>();
const finishCodec = jsonCodec<FinishInput>();

type Deps = {
  service: VisitService;
  client: () => Client;
  adoption: () => AdoptionFlow;
};

async function reportToApplication(deps: Deps, visitNumber: string, job: VisitJob, outcome: string): Promise<void> {
  if (!job.reportTo) return;
  try {
    const adoption = deps.adoption();
    await deps.client().invokeRPC(adoption.recordVisitOutcome, job.reportTo, { visitNumber, outcome });
  } catch (error: unknown) {
    // The application is already closed (for example withdrawn): nobody waits for the report.
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return;
    throw error;
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Books the visit at the visit service with a reference unique to this run."
class BookVisit implements Step<VisitJob> {
  public readonly inputCodec = visitJobCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "BookVisit"; }
  public async execute(context: AsyncContext, job: VisitJob): Promise<StepDecision> {
    await this.deps.service.book({
      reference: `${context.flowId}:${context.runId}`,
      visit_number: context.flowId,
      application_number: job.applicationNumber,
      applicant: job.applicant,
      animal: job.animal,
    }, context.cancellationSignal);
    return goTo(PollVisit, { job, attempt: 0 });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Waits with a growing delay, then reads the visit status until it is done."
class PollVisit implements Step<PollInput> {
  public readonly inputCodec = pollCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "PollVisit"; }
  public waitFor(_context: Context, input: PollInput): Wait {
    const seconds = Math.min(2 * 2 ** Math.min(input.attempt, 8), 300);
    return Wait.until(Timer.byDuration(seconds * 1000, "poll"));
  }
  public async execute(context: AsyncContext, input: PollInput): Promise<StepDecision> {
    const status = await this.deps.service.status(context.flowId, context.cancellationSignal);
    if (status === "scheduled") return goTo(PollVisit, { job: input.job, attempt: input.attempt + 1 });
    return goTo(FinishVisit, { job: input.job, outcome: status });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Cancels the visit at the service so no visitor is sent."
class CancelVisit implements Step<VisitJob> {
  public readonly inputCodec = visitJobCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "CancelVisit"; }
  public async execute(context: AsyncContext, job: VisitJob): Promise<StepDecision> {
    let status = await this.deps.service.cancel(context.flowId, context.cancellationSignal);
    // A booking call that was canceled mid-flight may still land after our cancellation; check and cancel again.
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const current = await this.deps.service.status(context.flowId, context.cancellationSignal);
      if (current !== "scheduled") { status = current; break; }
      status = await this.deps.service.cancel(context.flowId, context.cancellationSignal);
    }
    return goTo(FinishVisit, { job, outcome: status });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Records how the visit ended."
class FinishVisit implements Step<FinishInput> {
  public readonly inputCodec = finishCodec;
  public getStepType(): string { return "FinishVisit"; }
  public execute(context: Context, input: FinishInput): StepDecision {
    if (visitOutcome.get(context) === undefined) visitOutcome.set(context, input.outcome);
    return goTo(ReportVisit, input);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Tells the adoption application how the visit ended and closes the job."
class ReportVisit implements Step<FinishInput> {
  public readonly inputCodec = finishCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "ReportVisit"; }
  public async execute(context: AsyncContext, input: FinishInput): Promise<StepDecision> {
    const outcome = visitOutcome.get(context) ?? input.outcome;
    await reportToApplication(this.deps, context.flowId, input.job, outcome);
    return gracefulComplete(outcome);
  }
}

export class HomeVisitFlow implements Flow<VisitJob> {
  private readonly bookVisit: BookVisit;
  private readonly pollVisit: PollVisit;
  private readonly cancelVisit: CancelVisit;
  private readonly finishVisit = new FinishVisit();
  private readonly reportVisit: ReportVisit;

  public constructor(private readonly deps: Deps) {
    this.bookVisit = new BookVisit(deps);
    this.pollVisit = new PollVisit(deps);
    this.cancelVisit = new CancelVisit(deps);
    this.reportVisit = new ReportVisit(deps);
  }

  public getFlowType(): string { return "HomeVisitFlow"; }

  public getSteps(): StepList<VisitJob> {
    return StepList.startStep(this.bookVisit).otherSteps(this.pollVisit, this.cancelVisit, this.finishVisit, this.reportVisit);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [visitJob, visitOutcome] };
  }

  /** The visit team's stop: no visitor is sent. Safe to call again. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec })
  public stopVisit(context: Context, _reason: string): RPCResult<string> {
    if (visitOutcome.get(context) !== undefined) return { output: "already_ended" };
    const job = visitJob.get(context) ?? {};
    return {
      output: "stopping",
      nextSteps: [StepMovement.of(CancelVisit, job)],
      cancelingSteps: [BookVisit, PollVisit],
    };
  }

  /** Flow timeout (21 days): cancel at the service and end on its own. */
  public async handleTimeout(context: AsyncContext): Promise<StepDecision> {
    const job = visitJob.get(context) ?? {};
    const status = await this.deps.service.cancel(context.flowId, context.cancellationSignal);
    const outcome = status === "cancelled" ? "timed_out" : status;
    if (visitOutcome.get(context) === undefined) visitOutcome.set(context, outcome);
    await reportToApplication(this.deps, context.flowId, job, outcome);
    return forceComplete(outcome);
  }
}

