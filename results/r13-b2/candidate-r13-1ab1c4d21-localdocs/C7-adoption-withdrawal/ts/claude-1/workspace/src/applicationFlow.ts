import {
  Attribute, Channel, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
  FlowTimeoutPolicy, IdReusePolicy, InitialAttribute, LongPollTimeoutError, StepList, StepMovement, Timer, Wait,
  declareRPCMethod, deadEnd, goTo, gracefulComplete, jsonCodec, stringCodec,
  type AsyncContext, type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  HomeVisitFlow, VISIT_TIMEOUT_MS, isTerminalVisitStatus, visitApplication, visitStatus, visitStopReason,
  type VisitInput,
} from "./homeVisitFlow.js";

export interface ApplicationInput {
  readonly applicationNumber: string;
  readonly applicant: string;
  readonly animal: string;
}

/** starting-visit | visit-in-progress | awaiting-decision | approved | declined | withdrawn */
export const phase = new Attribute("phase", stringCodec);
export const applicationNumberAttr = new Attribute("application-number", stringCodec);
export const applicantAttr = new Attribute("applicant", stringCodec);
export const animalAttr = new Attribute("animal", stringCodec);
export const visitNumberAttr = new Attribute("visit-number", stringCodec);
export const visitOutcomeAttr = new Attribute("visit-outcome", stringCodec);
export const reasonAttr = new Attribute("reason", stringCodec);
export const stoppedVisitNumberAttr = new Attribute("stopped-visit-number", stringCodec);
export const decisionRequested = new Attribute("decision-requested", stringCodec);
const decisions = new Channel("counselor-decisions", stringCodec);

export const FINAL_PHASES = ["approved", "declined", "withdrawn"];
export const visitNumberFor = (applicationNumber: string): string => `adoption-${applicationNumber}`;
const withdrawalReason = (applicationNumber: string): string => `application-withdrawn:${applicationNumber}`;

export interface DecisionInput { readonly decision: "approve" | "decline" }
export interface DecisionOutput { readonly accepted: boolean; readonly phase: string; readonly reason?: string }
export interface WithdrawInput { readonly reason?: string }
export interface WithdrawOutput { readonly outcome: "withdrawn" | "already-withdrawn" | "ignored-already-decided"; readonly phase: string }

type ClientProvider = () => Client;
const applicationCodec = jsonCodec<ApplicationInput>({
  typeName: "ApplicationInput",
  decode: (value) => {
    const v = value as Partial<ApplicationInput>;
    if (typeof v.applicationNumber !== "string" || typeof v.applicant !== "string" || typeof v.animal !== "string") {
      throw new TypeError("invalid ApplicationInput");
    }
    return v as ApplicationInput;
  },
});
const awaitVisitCodec = jsonCodec<{ visitNumber: string; intervalMs: number }>();

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Starts the application's home visit as its own top-level visit job."
class StartVisit implements Step<ApplicationInput> {
  public readonly inputCodec = applicationCodec;
  public constructor(
    private readonly client: ClientProvider,
    private readonly visitFlow: HomeVisitFlow,
    private readonly awaitVisit: () => Step<{ visitNumber: string; intervalMs: number }>,
  ) {}
  public getStepType(): string { return "StartVisit"; }
  public getStepOptions() { return { executeMethodTimeoutMs: 60_000 }; }

  public async execute(context: AsyncContext, application: ApplicationInput): Promise<StepDecision> {
    const client = this.client();
    const visitNumber = visitNumberFor(application.applicationNumber);
    const visit: VisitInput = {
      visitNumber,
      applicationNumber: application.applicationNumber,
      applicant: application.applicant,
      animal: application.animal,
    };
    try {
      await client.startFlow(this.visitFlow, visitNumber, visit, {
        requestId: `visit-start:${application.applicationNumber}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        timeoutMs: VISIT_TIMEOUT_MS,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        attributes: [
          InitialAttribute.of(visitStatus, "booking"),
          InitialAttribute.of(visitApplication, application.applicationNumber),
        ],
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Someone else started this visit number: claim it only when it is this application's visit.
      const [owner] = await client.getAttributes(visitNumber, visitApplication);
      if (owner !== application.applicationNumber) {
        phase.set(context, "declined");
        reasonAttr.set(context, `visit number ${visitNumber} is already used by another job`);
        return gracefulComplete("declined");
      }
    }
    // Withdrawal race: the withdrawal RPC may have committed while the start was in flight.
    const [current] = await client.getAttributes(context.flowId, phase);
    if (current === "withdrawn") {
      await client.invokeRPC(this.visitFlow.stopVisit, visitNumber, { reason: withdrawalReason(application.applicationNumber) })
        .catch(ignoreClosed);
      return deadEnd();
    }
    visitNumberAttr.set(context, visitNumber);
    phase.set(context, "visit-in-progress");
    return goTo(this.awaitVisit(), { visitNumber, intervalMs: 2_000 });
  }
}

function ignoreClosed(error: unknown): void {
  if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError || error instanceof FlowClosingError) return;
  throw error;
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Waits for the home visit result; a pass goes to the counselor, anything else declines."
class AwaitVisit implements Step<{ visitNumber: string; intervalMs: number }> {
  public readonly inputCodec = awaitVisitCodec;
  public constructor(private readonly client: ClientProvider, private readonly decision: () => Step<string>) {}
  public getStepType(): string { return "AwaitVisit"; }
  public getStepOptions() { return { executeLockAttributes: [phase.lock()] }; }

  public async waitFor(context: AsyncContext, input: { visitNumber: string; intervalMs: number }): Promise<Wait> {
    // Read-only, idempotent read of the visit job (also works after it closed).
    const client = this.client();
    const [status] = await client.getAttributes(input.visitNumber, visitStatus);
    let outcome: string | undefined = isTerminalVisitStatus(status) ? status : undefined;
    if (outcome === undefined) {
      const info = await client.describeFlow(input.visitNumber);
      if (info.status !== "running") outcome = `ended-${info.status}`;
    }
    if (outcome !== undefined) {
      context.setStepExecutionLocal("outcome", outcome, stringCodec);
      return Wait.skipImmediately();
    }
    return Wait.until(Timer.byDuration(input.intervalMs, "visit-reconcile"));
  }

  public execute(context: Context, input: { visitNumber: string; intervalMs: number }): StepDecision {
    // Same lock as the withdrawal RPC: a withdrawal committed first wins.
    if (phase.get(context) !== "visit-in-progress") return deadEnd();
    const outcome = context.getStepExecutionLocal("outcome", stringCodec);
    if (outcome === undefined) {
      return goTo(this, { visitNumber: input.visitNumber, intervalMs: Math.min(input.intervalMs * 2, 120_000) });
    }
    visitOutcomeAttr.set(context, outcome);
    if (outcome === "pass") {
      phase.set(context, "awaiting-decision");
      return goTo(this.decision(), context.flowId);
    }
    phase.set(context, "declined");
    reasonAttr.set(context, `home visit ${outcome}`);
    return gracefulComplete("declined");
  }
}

// dex:group group-id:decision group-label:"Counselor decision"
// dex:explanation text:"Waits for the adoption counselor to approve or decline."
class AwaitDecision implements Step<string> {
  public readonly inputCodec = stringCodec;
  public getStepType(): string { return "AwaitDecision"; }
  public getStepOptions() { return { executeLockAttributes: [phase.lock()] }; }

  public waitFor(): Wait { return Wait.until(decisions.forOne()); }

  public execute(context: Context): StepDecision {
    if (phase.get(context) !== "awaiting-decision") return deadEnd();
    const [decision] = decisions.results(context);
    const approved = decision === "approve";
    phase.set(context, approved ? "approved" : "declined");
    reasonAttr.set(context, approved ? "approved by counselor" : "declined by counselor");
    return gracefulComplete(approved ? "approved" : "declined");
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Stops a still-running home visit and closes the application as withdrawn."
class Withdraw implements Step<string> {
  public readonly inputCodec = stringCodec;
  public constructor(private readonly client: ClientProvider, private readonly visitFlow: HomeVisitFlow) {}
  public getStepType(): string { return "Withdraw"; }
  public getStepOptions() { return { executeMethodTimeoutMs: 120_000 }; }

  public async execute(context: AsyncContext, applicationNumber: string): Promise<StepDecision> {
    const client = this.client();
    const visitNumber = visitNumberFor(applicationNumber);
    const ours = withdrawalReason(applicationNumber);
    try {
      await client.invokeRPC(this.visitFlow.stopVisit, visitNumber, { reason: ours });
    } catch (error: unknown) {
      ignoreClosed(error); // never started, or already finished
    }
    try {
      await client.waitForFlow(visitNumber, 60_000); // the stop is done once the visit job closes
    } catch (error: unknown) {
      if (error instanceof LongPollTimeoutError) throw new Error("visit job still stopping");
      ignoreClosed(error);
    }
    const [status, reason] = await client.getAttributes(visitNumber, visitStatus, visitStopReason);
    if (status === "cancelled" && reason === ours) {
      stoppedVisitNumberAttr.set(context, visitNumber);
    }
    return gracefulComplete("withdrawn");
  }
}

export class AdoptionApplicationFlow implements Flow<ApplicationInput> {
  private readonly startVisit: StartVisit;
  private readonly awaitVisit: AwaitVisit;
  private readonly awaitDecision: AwaitDecision;
  private readonly withdrawStep: Withdraw;

  public constructor(client: ClientProvider, visitFlow: HomeVisitFlow) {
    this.awaitDecision = new AwaitDecision();
    this.awaitVisit = new AwaitVisit(client, () => this.awaitDecision);
    this.startVisit = new StartVisit(client, visitFlow, () => this.awaitVisit);
    this.withdrawStep = new Withdraw(client, visitFlow);
  }

  public getFlowType(): string { return "AdoptionApplicationFlow"; }

  public getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.startVisit).otherSteps(this.awaitVisit, this.awaitDecision, this.withdrawStep);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [phase, applicationNumberAttr, applicantAttr, animalAttr, visitNumberAttr, visitOutcomeAttr, reasonAttr,
        stoppedVisitNumberAttr, decisionRequested],
      channels: [decisions],
    };
  }

  /** Counselor decision. Accepted only after a passed visit and before a withdrawal or earlier decision. */
  public recordDecision(context: Context, input: DecisionInput): RPCResult<DecisionOutput> {
    const current = phase.get(context) ?? "starting-visit";
    if (input.decision !== "approve" && input.decision !== "decline") {
      return { output: { accepted: false, phase: current, reason: "decision must be approve or decline" } };
    }
    if (current !== "awaiting-decision") {
      const reason = FINAL_PHASES.includes(current) ? "application is already closed" : "home visit has not passed yet";
      return { output: { accepted: false, phase: current, reason } };
    }
    if (decisionRequested.get(context)) {
      return { output: { accepted: false, phase: current, reason: "a decision was already submitted" } };
    }
    decisionRequested.set(context, input.decision);
    decisions.publish(context, input.decision);
    return { output: { accepted: true, phase: current } };
  }

  /** Withdrawal wins over everything not yet decided; after the counselor's decision it changes nothing. */
  public withdrawApplication(context: Context, _input: WithdrawInput): RPCResult<WithdrawOutput> {
    const current = phase.get(context) ?? "starting-visit";
    if (current === "withdrawn") return { output: { outcome: "already-withdrawn", phase: current } };
    if (current === "approved" || current === "declined") {
      return { output: { outcome: "ignored-already-decided", phase: current } };
    }
    phase.set(context, "withdrawn");
    reasonAttr.set(context, "withdrawn by applicant");
    return {
      output: { outcome: "withdrawn", phase: "withdrawn" },
      nextSteps: [StepMovement.of(this.withdrawStep, applicationNumberOf(context))],
      cancelingSteps: [this.startVisit, this.awaitVisit, this.awaitDecision],
    };
  }
}

function applicationNumberOf(context: Context): string {
  return applicationNumberAttr.get(context) ?? context.flowId;
}

declareRPCMethod(AdoptionApplicationFlow, "recordDecision", { inputCodec: jsonCodec<DecisionInput>(), lockAttributes: [phase.lock()] });
declareRPCMethod(AdoptionApplicationFlow, "withdrawApplication", { inputCodec: jsonCodec<WithdrawInput>(), lockAttributes: [phase.lock()] });

export function initialApplicationAttributes(application: ApplicationInput) {
  return [
    InitialAttribute.of(phase, "starting-visit"),
    InitialAttribute.of(applicationNumberAttr, application.applicationNumber),
    InitialAttribute.of(applicantAttr, application.applicant),
    InitialAttribute.of(animalAttr, application.animal),
  ];
}
