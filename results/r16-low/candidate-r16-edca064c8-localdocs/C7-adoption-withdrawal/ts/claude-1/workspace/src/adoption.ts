import {
  Attribute, Channel, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowAlreadyStartedError,
  IdReusePolicy, InitialAttribute, StepList, Timer, Wait, FlowTimeoutPolicy, goTo, gracefulComplete,
  jsonCodec, stringCodec, rpc,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import { HomeVisitFlow, VISIT_LIMIT_MS, visitJob, visitOutcome, type VisitJob } from "./visit.js";

export interface Application {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
  /** Visit number for the home visit; defaults to `visit-<applicationNumber>`. */
  readonly visitNumber?: string;
}

export const applicationCodec = jsonCodec<Application>({
  typeName: "Application",
  decode: (value) => {
    const v = (value ?? {}) as Record<string, unknown>;
    if (typeof v.applicationNumber !== "string" || typeof v.applicant !== "string" || typeof v.animal !== "string") {
      throw new TypeError("invalid Application");
    }
    return {
      applicationNumber: v.applicationNumber, applicant: v.applicant, animal: v.animal,
      visitNumber: typeof v.visitNumber === "string" ? v.visitNumber : undefined,
    };
  },
});

export interface VisitReport { readonly visitNumber: string; readonly outcome: string }
const visitReportCodec = jsonCodec<VisitReport>();
interface ResultInput { readonly app: Application; readonly outcome: string }
const resultCodec = jsonCodec<ResultInput>();

/** awaiting_visit -> awaiting_decision -> approved | declined; withdrawn at any time before a decision is applied. */
export const status = new Attribute("status", stringCodec);
export const applicationNumberAttr = new Attribute("application-number", stringCodec);
export const applicantAttr = new Attribute("applicant", stringCodec);
export const animalAttr = new Attribute("animal", stringCodec);
export const visitNumberAttr = new Attribute("visit-number", stringCodec);
/** pass | fail | cancelled | timed_out | none: how the home visit ended. */
export const visitResultAttr = new Attribute("visit-result", stringCodec);
export const declineReasonAttr = new Attribute("decline-reason", stringCodec);
/** Set when a withdrawal stopped a visit that was still going. */
export const stoppedVisitNumber = new Attribute("stopped-visit-number", stringCodec);

const visitReports = new Channel("visit-reports", stringCodec);
const withdrawals = new Channel("withdrawals", stringCodec);
const decisions = new Channel("decisions", stringCodec);

const RECONCILE_MS = 5 * 60_000;
const CLOSED = new Set(["approved", "declined", "withdrawn"]);

type Deps = { client: () => Client; visitFlow: HomeVisitFlow };

export function visitNumberOf(app: Application): string {
  return app.visitNumber ?? `visit-${app.applicationNumber}`;
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Starts the home visit job under its own visit number, claiming an existing one only if it is ours."
class StartVisit implements Step<Application> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "StartVisit"; }
  public async execute(context: AsyncContext, app: Application): Promise<StepDecision> {
    const visitNumber = visitNumberOf(app);
    const job: VisitJob = {
      applicationNumber: app.applicationNumber, applicant: app.applicant, animal: app.animal, reportTo: context.flowId,
    };
    const client = this.deps.client();
    try {
      await client.startFlow(this.deps.visitFlow, visitNumber, job, {
        requestId: `adoption-visit:${context.flowId}:${context.runId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        timeoutMs: VISIT_LIMIT_MS,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        attributes: [InitialAttribute.of(visitJob, job)],
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Someone else started this visit number. Only claim it when it belongs to this application.
      const [existing] = await client.getAttributes(visitNumber, visitJob);
      if (existing?.applicationNumber !== app.applicationNumber) {
        return goTo(ApplyVisitResult, { app, outcome: "conflict" });
      }
    }
    return goTo(AwaitVisit, app);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Waits for the visit report, a withdrawal, or a reconcile timer."
class AwaitVisit implements Step<Application> {
  public readonly inputCodec = applicationCodec;
  public getStepType(): string { return "AwaitVisit"; }
  public waitFor(_context: Context, _app: Application): Wait {
    // Channel conditions are declaration-ordered: a withdrawal outranks a visit report.
    return Wait.anyOf(withdrawals.forOne(), visitReports.forOne(), Timer.byDuration(RECONCILE_MS, "reconcile"));
  }
  public execute(context: Context, app: Application): StepDecision {
    if (withdrawals.results(context).length > 0) return goTo(StopVisit, app);
    const [outcome] = visitReports.results(context);
    if (outcome !== undefined) return goTo(ApplyVisitResult, { app, outcome });
    return goTo(ReconcileVisit, app);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Reads the visit job's own status when no report arrived, in case it ended without reporting."
class ReconcileVisit implements Step<Application> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "ReconcileVisit"; }
  public async execute(_context: AsyncContext, app: Application): Promise<StepDecision> {
    const client = this.deps.client();
    const visitNumber = visitNumberOf(app);
    try {
      const info = await client.describeFlow(visitNumber);
      if (info.status === "running") return goTo(AwaitVisit, app);
      const [outcome] = await client.getAttributes(visitNumber, visitOutcome);
      return goTo(ApplyVisitResult, { app, outcome: outcome ?? "none" });
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return goTo(ApplyVisitResult, { app, outcome: "none" });
      throw error;
    }
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Applies the visit result under the status lock; a withdrawal wins."
class ApplyVisitResult implements Step<ResultInput> {
  public readonly inputCodec = resultCodec;
  public getStepType(): string { return "ApplyVisitResult"; }
  public getStepOptions() { return { executeLockAttributes: [status.lock()] }; }
  public execute(context: Context, input: ResultInput): StepDecision {
    if (status.get(context) === "withdrawn") return goTo(StopVisit, input.app);
    visitResultAttr.set(context, input.outcome);
    if (input.outcome === "pass") {
      status.set(context, "awaiting_decision");
      return goTo(AwaitDecision, input.app);
    }
    status.set(context, "declined");
    declineReasonAttr.set(context, input.outcome === "conflict" ? "visit_number_conflict" : `visit_${input.outcome}`);
    return gracefulComplete("declined");
  }
}

// dex:group group-id:decision group-label:"Decision"
// dex:explanation text:"Waits for the adoption counselor's decision or a withdrawal."
class AwaitDecision implements Step<Application> {
  public readonly inputCodec = applicationCodec;
  public getStepType(): string { return "AwaitDecision"; }
  public waitFor(_context: Context, _app: Application): Wait {
    return Wait.anyOf(withdrawals.forOne(), decisions.forOne());
  }
  public getStepOptions() { return { executeLockAttributes: [status.lock()] }; }
  public execute(context: Context, app: Application): StepDecision {
    if (status.get(context) === "withdrawn" || withdrawals.results(context).length > 0) return goTo(StopVisit, app);
    const [decision] = decisions.results(context);
    if (decision === "approve") {
      status.set(context, "approved");
      return gracefulComplete("approved");
    }
    status.set(context, "declined");
    declineReasonAttr.set(context, "counselor");
    return gracefulComplete("declined");
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Stops the home visit if it is still going, then closes the application as withdrawn."
class StopVisit implements Step<Application> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly deps: Deps) {}
  public getStepType(): string { return "StopVisit"; }
  public async execute(context: AsyncContext, app: Application): Promise<StepDecision> {
    const [stopped] = await this.deps.client().getAttributes(context.flowId, stoppedVisitNumber);
    if (stopped !== undefined) {
      try {
        await this.deps.client().invokeRPC(this.deps.visitFlow.stopVisit, stopped, `application ${app.applicationNumber} withdrawn`);
      } catch (error: unknown) {
        // The visit job already ended, so there is nothing left to stop.
        if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) throw error;
      }
    }
    return gracefulComplete("withdrawn");
  }
}

export class AdoptionFlow implements Flow<Application> {
  private readonly startVisit: StartVisit;
  private readonly awaitVisit = new AwaitVisit();
  private readonly reconcileVisit: ReconcileVisit;
  private readonly applyVisitResult = new ApplyVisitResult();
  private readonly awaitDecision = new AwaitDecision();
  private readonly stopVisitStep: StopVisit;

  public constructor(deps: Deps) {
    this.startVisit = new StartVisit(deps);
    this.reconcileVisit = new ReconcileVisit(deps);
    this.stopVisitStep = new StopVisit(deps);
  }

  public getFlowType(): string { return "AdoptionFlow"; }

  public getSteps(): StepList<Application> {
    return StepList.startStep(this.startVisit).otherSteps(
      this.awaitVisit, this.reconcileVisit, this.applyVisitResult, this.awaitDecision, this.stopVisitStep,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [status, applicationNumberAttr, applicantAttr, animalAttr, visitNumberAttr, visitResultAttr, declineReasonAttr, stoppedVisitNumber],
      channels: [visitReports, withdrawals, decisions],
    };
  }

  /** Called by the home visit job when it ends. A repeat is harmless. */
  @rpc({ inputCodec: visitReportCodec })
  public recordVisitOutcome(context: Context, report: VisitReport): void {
    if (report.visitNumber !== visitNumberAttr.get(context)) return;
    visitReports.publish(context, report.outcome);
  }

  /** The counselor's decision: "approve" or "decline". Applied by the flow unless a withdrawal comes first. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec })
  public decideApplication(context: Context, decision: string): RPCResult<string> {
    if (decision !== "approve" && decision !== "decline") throw new TypeError("decision must be approve or decline");
    const current = status.get(context);
    if (current !== "awaiting_decision") return { output: `ignored:${current ?? "unknown"}` };
    decisions.publish(context, decision);
    return { output: "accepted" };
  }

  /** Withdrawal wins over any decision not yet applied. After a decision it changes nothing. */
  @rpc({ inputCodec: stringCodec, outputCodec: stringCodec, lockAttributes: [status.lock()] })
  public withdrawApplication(context: Context, _reason: string): RPCResult<string> {
    const current = status.get(context) ?? "unknown";
    if (CLOSED.has(current)) return { output: `no_change:${current}` };
    if (current === "awaiting_visit") stoppedVisitNumber.set(context, visitNumberAttr.get(context)!);
    status.set(context, "withdrawn");
    withdrawals.publish(context, "withdrawn");
    return { output: "withdrawn" };
  }
}

export function initialAttributes(app: Application) {
  return [
    InitialAttribute.of(status, "awaiting_visit"),
    InitialAttribute.of(applicationNumberAttr, app.applicationNumber),
    InitialAttribute.of(applicantAttr, app.applicant),
    InitialAttribute.of(animalAttr, app.animal),
    InitialAttribute.of(visitNumberAttr, visitNumberOf(app)),
  ];
}
