import {
  Attribute, Timer, Wait, StepList, StepMovement, booleanCodec, deadEnd, goTo, jsonCodec, stringCodec, rpc,
  FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  visitOutcomeAttr, visitRequestAttr, visitStartOptions, type HomeVisitFlow, type VisitRequest,
} from "./visit-flow.js";

export interface ApplicationInput {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
  /** Optional; defaults to `visit-<applicationNumber>`. */
  readonly visitNumber?: string;
}

/** stage: visit_pending -> awaiting_decision -> approved | declined; withdrawn from any stage before the decision. */
export type Stage = "visit_pending" | "awaiting_decision" | "approved" | "declined" | "withdrawn";
const DECIDED: readonly string[] = ["approved", "declined", "withdrawn"];

export const applicationFlowId = (applicationNumber: string) => `application-${applicationNumber}`;

const applicationCodec = jsonCodec<ApplicationInput>({
  typeName: "ApplicationInput",
  decode: (v) => {
    const a = v as Partial<ApplicationInput>;
    if (!a?.applicationNumber || !a.applicant || !a.animal) throw new TypeError("invalid ApplicationInput");
    return a as ApplicationInput;
  },
});
interface VisitResult { readonly visitNumber: string; readonly runId?: string; readonly outcome: string }
const visitResultCodec = jsonCodec<VisitResult>({ typeName: "VisitResult", decode: (v) => v as VisitResult });
const awaitCodec = jsonCodec<{ application: ApplicationInput; polls: number }>({ typeName: "AwaitInput", decode: (v) => v as never });

export const stageAttr = new Attribute("stage", stringCodec);
export const applicationAttr = new Attribute("application", applicationCodec);
export const visitNumberAttr = new Attribute("visit-number", stringCodec);
export const visitRunIdAttr = new Attribute("visit-run-id", stringCodec);
export const visitOutcomeSeenAttr = new Attribute("visit-outcome", stringCodec);
export const stoppedVisitAttr = new Attribute("stopped-visit-number", stringCodec);
export const reasonAttr = new Attribute("reason", stringCodec);
export const withdrawnAttr = new Attribute("withdrawn", booleanCodec);

export interface Deps { client: Client; visits: HomeVisitFlow; application: AdoptionApplicationFlow }
export const visitNumberOf = (a: ApplicationInput) => a.visitNumber ?? `visit-${a.applicationNumber}`;
const visitRequestOf = (a: ApplicationInput): VisitRequest => ({
  visitNumber: visitNumberOf(a), applicationNumber: a.applicationNumber, applicant: a.applicant, animal: a.animal,
  applicationFlowId: applicationFlowId(a.applicationNumber),
});
const startRequestId = (a: ApplicationInput) => `start-visit:${applicationFlowId(a.applicationNumber)}`;
const isGone = (e: unknown) =>
  e instanceof FlowNotActiveOrNotFoundError || e instanceof FlowNotFoundError || e instanceof FlowClosingError;

/** Starts (or claims) the home visit, which is its own top-level Flow keyed by the visit number. */
class StartVisit implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly deps: () => Deps) {}
  public getStepType() { return "StartVisit"; }
  public async execute(context: AsyncContext, application: ApplicationInput): Promise<StepDecision> {
    const { client, visits } = this.deps();
    const request = visitRequestOf(application);
    let runId: string | undefined;
    try {
      runId = await client.startFlow(visits, request.visitNumber, request, visitStartOptions(request, startRequestId(application)));
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Someone else (e.g. a partner shelter) started this visit number: claim it only if it is ours.
      const info = await client.describeFlow(request.visitNumber);
      const [existing] = await client.getAttributes(request.visitNumber, visitRequestAttr);
      if (existing && existing.applicationNumber && existing.applicationNumber !== application.applicationNumber) {
        await client.invokeRPCWithOptions(
          this.deps().application.recordVisitResult, context.flowId,
          { visitNumber: request.visitNumber, outcome: "conflict" }, { requestId: `visit-conflict:${context.flowId}` });
        return deadEnd();
      }
      runId = info.runId;
    }
    visitRunIdAttr.set(context, runId);
    return goTo(AwaitVisit, { application, polls: 0 });
  }
}

/** Fallback for the child's report: reads the claimed visit run's status and outcome. */
class AwaitVisit implements Step<{ application: ApplicationInput; polls: number }> {
  public readonly inputCodec = awaitCodec;
  public constructor(private readonly deps: () => Deps) {}
  public getStepType() { return "AwaitVisit"; }
  public getStepOptions(): StepOptions { return {}; }
  public waitFor(): Wait { return Wait.until(Timer.byDuration(5 * 60_000, "reconcile")); }
  public async execute(context: AsyncContext, input: { application: ApplicationInput; polls: number }): Promise<StepDecision> {
    const { client, application } = this.deps();
    if (stageAttr.get(context) !== "visit_pending") return deadEnd();
    const visitNumber = visitNumberOf(input.application);
    const runId = visitRunIdAttr.get(context);
    const info = await client.describeFlow(visitNumber, runId);
    if (info.status === "running") return goTo(AwaitVisit, { application: input.application, polls: input.polls + 1 });
    const [outcome] = await client.getAttributes(visitNumber, visitOutcomeAttr);
    // A visit that closed without any outcome (e.g. stopped from outside) cannot pass.
    await client.invokeRPCWithOptions(application.recordVisitResult, context.flowId,
      { visitNumber, runId, outcome: outcome ?? "cancelled" }, { requestId: `visit-reconcile:${runId ?? visitNumber}` });
    return deadEnd();
  }
}

/** After a withdrawal: stop the visit by its number so that no visitor is sent. */
class StopVisit implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(private readonly deps: () => Deps) {}
  public getStepType() { return "StopVisit"; }
  public async execute(context: AsyncContext, application: ApplicationInput): Promise<StepDecision> {
    const { client, visits } = this.deps();
    const request = visitRequestOf(application);
    let runId: string | undefined;
    try {
      // The start may not have happened yet (or its result was cut off): the same request ID makes this a no-op
      // when it did, and otherwise creates the visit so that the stop below has something to stop.
      runId = await client.startFlow(visits, request.visitNumber, request, visitStartOptions(request, startRequestId(application)));
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
    }
    try {
      await client.invokeRPCWithOptions(visits.stopVisit, request.visitNumber, `withdrawn:${application.applicationNumber}`,
        { requestId: `stop-visit:${context.flowId}` }, runId);
    } catch (error) {
      if (!isGone(error)) throw error; // visit already ended: nothing to stop
    }
    return deadEnd();
  }
}

export interface ApplicationState {
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
  readonly stage?: string;
  readonly visitNumber?: string;
  readonly visitOutcome?: string;
  readonly stoppedVisitNumber?: string;
  readonly reason?: string;
}
export interface Change { readonly changed: boolean; readonly stage: string }

export class AdoptionApplicationFlow implements Flow<ApplicationInput> {
  private readonly startVisit: StartVisit;
  private readonly awaitVisit: AwaitVisit;
  private readonly stopVisit: StopVisit;
  public constructor(deps: () => Deps) {
    this.startVisit = new StartVisit(deps);
    this.awaitVisit = new AwaitVisit(deps);
    this.stopVisit = new StopVisit(deps);
  }
  public getFlowType() { return "AdoptionApplicationFlow"; }
  public getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.startVisit).otherSteps(this.awaitVisit, this.stopVisit);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [stageAttr, applicationAttr, visitNumberAttr, visitRunIdAttr, visitOutcomeSeenAttr, stoppedVisitAttr, reasonAttr, withdrawnAttr] };
  }

  // All three decision-making RPCs share the stage lock, so they are applied one after another and the first
  // to commit wins; a withdrawal that commits first closes the others out, a later withdrawal changes nothing.

  /** The visit (or the reconcile fallback) reports its result. Pass: awaiting the counselor; anything else: declined. */
  @rpc({ inputCodec: visitResultCodec, outputCodec: jsonCodec<Change>(), lockAttributes: [stageAttr.lock()] })
  public recordVisitResult(context: Context, result: VisitResult): RPCResult<Change> {
    const stage = stageAttr.get(context) ?? "";
    if (stage !== "visit_pending") return { output: { changed: false, stage } };
    visitOutcomeSeenAttr.set(context, result.outcome);
    const next: Stage = result.outcome === "pass" ? "awaiting_decision" : "declined";
    stageAttr.set(context, next);
    if (next === "declined") {
      reasonAttr.set(context, result.outcome === "fail" ? "home visit failed" : `home visit ended: ${result.outcome}`);
    }
    return { output: { changed: true, stage: next }, cancelingSteps: [StartVisit, AwaitVisit] };
  }

  /** The adoption counselor approves or declines, once, after a passed visit. */
  @rpc({ inputCodec: jsonCodec<{ approve: boolean }>(), outputCodec: jsonCodec<Change>(), lockAttributes: [stageAttr.lock()] })
  public decide(context: Context, input: { approve: boolean }): RPCResult<Change> {
    const stage = stageAttr.get(context) ?? "";
    if (stage !== "awaiting_decision") return { output: { changed: false, stage } };
    const next: Stage = input.approve ? "approved" : "declined";
    stageAttr.set(context, next);
    if (!input.approve) reasonAttr.set(context, "declined by counselor");
    return { output: { changed: true, stage: next } };
  }

  /** The applicant withdraws: wins over everything that has not committed yet; no effect after the decision. */
  @rpc({ inputCodec: stringCodec, outputCodec: jsonCodec<Change>(), lockAttributes: [stageAttr.lock()] })
  public withdraw(context: Context, _note: string): RPCResult<Change> {
    const stage = stageAttr.get(context) ?? "";
    if (DECIDED.includes(stage)) return { output: { changed: false, stage } };
    stageAttr.set(context, "withdrawn");
    if (stage !== "visit_pending") return { output: { changed: true, stage: "withdrawn" } };
    const application = applicationAttr.get(context)!;
    stoppedVisitAttr.set(context, visitNumberOf(application));
    return {
      output: { changed: true, stage: "withdrawn" },
      cancelingSteps: [StartVisit, AwaitVisit],
      nextSteps: [StepMovement.of(StopVisit, application)],
    };
  }

  @rpc({ outputCodec: jsonCodec<ApplicationState>() })
  public getState(context: Context): RPCResult<ApplicationState> {
    return { output: readState(context) };
  }
}

function readState(context: Context): ApplicationState {
  const application = applicationAttr.get(context);
  return {
    applicationNumber: application?.applicationNumber, applicant: application?.applicant, animal: application?.animal,
    stage: stageAttr.get(context), visitNumber: visitNumberAttr.get(context), visitOutcome: visitOutcomeSeenAttr.get(context),
    stoppedVisitNumber: stoppedVisitAttr.get(context), reason: reasonAttr.get(context),
  };
}
