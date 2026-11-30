import {
  Attribute, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, StepList, StepMovement, Timer, Wait, deadEnd,
  declareRPCMethod, forceComplete, goTo, jsonCodec, voidCodec, type Client, type Context,
  type Flow, type RPCResult, type Step, type StepDecision,
} from "@superdurable/dex";
import {
  HomeVisitFlow, claimHomeVisit, visitFlowId, visitState, type VisitState,
} from "./home-visit.js";
import { pollDelay } from "./timing.js";

export interface ApplicationInput {
  applicationNumber: string;
  applicant: string;
  animal: string;
}

export type CounselorDecision = "approve" | "decline";
type ApplicationStatus = "awaiting_visit" | "awaiting_counselor" | "approved" | "declined" | "withdrawn";
type CancellationStatus = "pending" | "stopped" | "already_ended" | "unavailable";
type VisitResult = "pass" | "fail" | "cancelled" | "timed_out" | "service_error"
  | "cancellation_failed" | "unavailable" | "identity_conflict";

export interface ApplicationState extends ApplicationInput {
  status: ApplicationStatus;
  visitNumber: string;
  visitRunId?: string;
  visitResult?: VisitResult;
  pendingDecision?: CounselorDecision;
  visitCancellation?: CancellationStatus;
  stoppedVisitNumber?: string;
}

type ClaimResult = { runId: string } | { failure: "identity_conflict" };
export interface ClientProvider { get(): Client }
interface VisitClaim { visitNumber: string; runId: string }
interface Candidate { result: VisitResult }
interface StopResult { cancellation: Exclude<CancellationStatus, "pending"> }

const applicationInputCodec = jsonCodec<ApplicationInput>({ typeName: "ApplicationInput" });
const claimResultCodec = jsonCodec<ClaimResult>({ typeName: "ClaimResult" });
const visitClaimCodec = jsonCodec<VisitClaim>({ typeName: "VisitClaim" });
const candidateCodec = jsonCodec<Candidate>({ typeName: "VisitResult" });
const decisionCodec = jsonCodec<{ decision: CounselorDecision }>({ typeName: "CounselorDecision" });
const stopResultCodec = jsonCodec<StopResult>({ typeName: "StopResult" });

const SETTLEMENT_MS = 1_000;
export const applicationState = new Attribute("application_state", jsonCodec<ApplicationState>()).writesRequireLock();

function application(context: Context): ApplicationState {
  const state = applicationState.get(context);
  if (!state) throw new Error("Missing adoption application state");
  return state;
}

function visitNumberFor(applicationNumber: string): string {
  return `adoption-${applicationNumber}`;
}

export function applicationFlowId(applicationNumber: string): string {
  return `adoption.${applicationNumber}`;
}

export function startAdoption(client: Client, flow: AdoptionFlow, input: ApplicationInput, requestId: string) {
  return client.startFlow(flow, applicationFlowId(input.applicationNumber), input, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [InitialAttribute.of(applicationState, {
      ...input,
      status: "awaiting_visit",
      visitNumber: visitNumberFor(input.applicationNumber),
    })],
  });
}

function inactive(error: unknown): boolean {
  return error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError;
}

// dex:group group-id:start-visit group-label:"Claim home visit"
// dex:explanation text:"Start or claim the matching home visit and pass its exact run ID to the application."
class StartApplicationVisit implements Step<ApplicationInput> {
  readonly inputCodec = applicationInputCodec;
  constructor(private readonly client: ClientProvider, private readonly visits: HomeVisitFlow) {}
  getStepType() { return "StartApplicationVisit"; }

  async execute(context: Context, input: ApplicationInput): Promise<StepDecision> {
    const runId = await claimHomeVisit(this.client.get(), this.visits, {
      ...input,
      visitNumber: visitNumberFor(input.applicationNumber),
      awaitActivation: true,
    }, `application-visit:${context.runId}`);
    if (!runId) return goTo(RouteVisitClaim, { failure: "identity_conflict" });
    return goTo(RouteVisitClaim, { runId });
  }
}

// dex:group group-id:route-claim group-label:"Record claimed visit"
// dex:explanation text:"Persist the claimed run and route it to activation or withdrawal cleanup."
class RouteVisitClaim implements Step<ClaimResult> {
  readonly inputCodec = claimResultCodec;
  getStepType() { return "RouteVisitClaim"; }
  getStepOptions() { return { executeLockAttributes: [applicationState.lock()] }; }

  execute(context: Context, claim: ClaimResult): StepDecision {
    const state = application(context);
    if ("failure" in claim) {
      if (state.status === "withdrawn") return goTo(FinishWithdrawal, { cancellation: "already_ended" });
      return goTo(ApplyVisitResult, { result: claim.failure });
    }
    applicationState.set(context, { ...state, visitRunId: claim.runId });
    const visit = { runId: claim.runId, visitNumber: state.visitNumber };
    if (state.status === "withdrawn") return goTo(StopApplicationVisit, visit);
    return goTo(ActivateApplicationVisit, visit);
  }
}

// dex:group group-id:activate group-label:"Release visit for booking"
// dex:explanation text:"Activate the claimed visit so the visit team can book it."
class ActivateApplicationVisit implements Step<VisitClaim> {
  readonly inputCodec = visitClaimCodec;
  constructor(private readonly client: ClientProvider, private readonly visits: HomeVisitFlow) {}
  getStepType() { return "ActivateApplicationVisit"; }


  async execute(context: Context, visit: VisitClaim): Promise<StepDecision> {
    if (application(context).status === "withdrawn") return deadEnd();
    try {
      await this.client.get().invokeRPCWithOptions(this.visits.activate, visitFlowId(visit.visitNumber),
        { requestId: `activate:${context.runId}` }, visit.runId);
    } catch (error) {
      if (!inactive(error)) throw error;
    }
    return goTo(CheckApplicationVisit, visit);
  }
}

async function closedVisit(client: Client, visit: VisitClaim): Promise<VisitState | null | undefined> {
  const id = visitFlowId(visit.visitNumber);
  try {
    const info = await client.describeFlow(id, visit.runId);
    if (info.status === "running") return undefined;
    const [state] = await client.getFlowRunAttributes(id, visit.runId, visitState);
    return state ?? null;
  } catch (error) {
    if (error instanceof FlowNotFoundError) return null;
    throw error;
  }
}

function visitResult(state: VisitState | null): VisitResult {
  if (state?.status === "pass" || state?.status === "fail" || state?.status === "cancelled"
    || state?.status === "timed_out" || state?.status === "service_error"
    || state?.status === "cancellation_failed") return state.status;
  return "unavailable";
}

// dex:group group-id:visit-result group-label:"Wait for home visit"
// dex:explanation text:"Reconcile the terminal outcome of the exact claimed home visit run."
class CheckApplicationVisit implements Step<VisitClaim> {
  readonly inputCodec = visitClaimCodec;
  constructor(private readonly client: ClientProvider) {}
  getStepType() { return "CheckApplicationVisit"; }

  waitFor(context: Context): Wait {
    return Wait.until(Timer.byDuration(pollDelay(context.flowStartedAt), "visit-result"));
  }

  async execute(context: Context, visit: VisitClaim): Promise<StepDecision> {
    if (application(context).status === "withdrawn") return deadEnd();
    const result = await closedVisit(this.client.get(), visit);
    if (result === undefined) return goTo(CheckApplicationVisit, visit);
    return goTo(ApplyVisitResult, { result: visitResult(result) });
  }
}

// dex:group group-id:apply-visit group-label:"Settle visit result"
// dex:explanation text:"Give concurrent withdrawals priority before opening counselor review or declining the application."
class ApplyVisitResult implements Step<Candidate> {
  readonly inputCodec = candidateCodec;
  getStepType() { return "ApplyVisitResult"; }
  getStepOptions() { return { executeLockAttributes: [applicationState.lock()] }; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(SETTLEMENT_MS, "visit-settlement"));
  }

  execute(context: Context, { result }: Candidate): StepDecision {
    const state = application(context);
    if (state.status !== "awaiting_visit") return deadEnd();
    if (result === "pass") {
      applicationState.set(context, { ...state, status: "awaiting_counselor", visitResult: result });
      return deadEnd();
    }
    applicationState.set(context, { ...state, status: "declined", visitResult: result });
    return forceComplete("declined");
  }
}

// dex:group group-id:counselor group-label:"Settle counselor decision"
// dex:explanation text:"Finalize the counselor decision only if the withdrawal window remains open."
class FinalizeCounselorDecision implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "FinalizeCounselorDecision"; }
  getStepOptions() { return { executeLockAttributes: [applicationState.lock()] }; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(SETTLEMENT_MS, "counselor-settlement"));
  }

  execute(context: Context): StepDecision {
    const state = application(context);
    if (state.status !== "awaiting_counselor" || !state.pendingDecision) return deadEnd();
    const status = state.pendingDecision === "approve" ? "approved" : "declined";
    applicationState.set(context, { ...state, status, pendingDecision: undefined });
    return forceComplete(status);
  }
}

// dex:group group-id:stop-visit group-label:"Stop claimed home visit"
// dex:explanation text:"Request provider cleanup through the exact claimed home visit run."
class StopApplicationVisit implements Step<VisitClaim> {
  readonly inputCodec = visitClaimCodec;
  constructor(private readonly client: ClientProvider, private readonly visits: HomeVisitFlow) {}
  getStepType() { return "StopApplicationVisit"; }

  async execute(context: Context, visit: VisitClaim): Promise<StepDecision> {
    try {
      await this.client.get().invokeRPCWithOptions(this.visits.stop, visitFlowId(visit.visitNumber),
        { requestId: `withdraw:${context.runId}` }, visit.runId);
    } catch (error) {
      if (!inactive(error)) throw error;
    }
    return goTo(ConfirmVisitStopped, visit);
  }
}

// dex:group group-id:confirm-stop group-label:"Confirm home visit stop"
// dex:explanation text:"Read the claimed visit's final state and distinguish a stop from an already ended visit."
class ConfirmVisitStopped implements Step<VisitClaim> {
  readonly inputCodec = visitClaimCodec;
  constructor(private readonly client: ClientProvider) {}
  getStepType() { return "ConfirmVisitStopped"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(1_000, "confirm-stop"));
  }

  async execute(_context: Context, visit: VisitClaim): Promise<StepDecision> {
    const result = await closedVisit(this.client.get(), visit);
    if (result === undefined) return goTo(ConfirmVisitStopped, visit);
    if (result?.status === "cancelled" || (result && "providerStatus" in result && result.providerStatus === "cancelled")) {
      return goTo(FinishWithdrawal, { cancellation: "stopped" });
    }
    const outcome = visitResult(result);
    const cancellation = outcome === "unavailable" || outcome === "cancellation_failed"
      ? "unavailable" : "already_ended";
    return goTo(FinishWithdrawal, { cancellation });
  }
}

// dex:group group-id:withdraw group-label:"Close withdrawal"
// dex:explanation text:"Store the visit number when its stop was confirmed and close the withdrawn application."
class FinishWithdrawal implements Step<StopResult> {
  readonly inputCodec = stopResultCodec;
  getStepType() { return "FinishWithdrawal"; }
  getStepOptions() { return { executeLockAttributes: [applicationState.lock()] }; }

  execute(context: Context, { cancellation }: StopResult): StepDecision {
    const state = application(context);
    applicationState.set(context, {
      ...state,
      visitCancellation: cancellation,
      stoppedVisitNumber: cancellation === "stopped" ? state.visitNumber : undefined,
    });
    return forceComplete("withdrawn");
  }
}

const decisionResultCodec = jsonCodec<{ accepted: boolean; status: ApplicationStatus }>();

export class AdoptionFlow implements Flow<ApplicationInput> {
  private readonly startVisit: StartApplicationVisit;
  private readonly routeClaim = new RouteVisitClaim();
  private readonly activateVisit: ActivateApplicationVisit;
  private readonly checkVisit: CheckApplicationVisit;
  private readonly applyVisit = new ApplyVisitResult();
  private readonly finalizeDecision = new FinalizeCounselorDecision();
  private readonly stopVisit: StopApplicationVisit;
  private readonly confirmStop: ConfirmVisitStopped;
  private readonly finishWithdrawal = new FinishWithdrawal();

  constructor(client: ClientProvider, visits: HomeVisitFlow) {
    this.startVisit = new StartApplicationVisit(client, visits);
    this.activateVisit = new ActivateApplicationVisit(client, visits);
    this.checkVisit = new CheckApplicationVisit(client);
    this.stopVisit = new StopApplicationVisit(client, visits);
    this.confirmStop = new ConfirmVisitStopped(client);
  }

  getFlowType() { return "AdoptionFlow"; }

  getSteps(): StepList<ApplicationInput> {
    return StepList.startStep(this.startVisit).otherSteps(
      this.routeClaim, this.activateVisit, this.checkVisit, this.applyVisit,
      this.finalizeDecision, this.stopVisit, this.confirmStop, this.finishWithdrawal,
    );
  }

  getPersistenceSchema() { return { attributes: [applicationState] }; }

  decide(context: Context, { decision }: { decision: CounselorDecision }): RPCResult<{ accepted: boolean; status: ApplicationStatus }> {
    const state = application(context);
    if (state.status !== "awaiting_counselor" || state.pendingDecision) {
      return { output: { accepted: false, status: state.status } };
    }
    applicationState.set(context, { ...state, pendingDecision: decision });
    return {
      output: { accepted: true, status: state.status },
      nextSteps: [StepMovement.of(FinalizeCounselorDecision, undefined)],
    };
  }

  withdraw(context: Context): RPCResult<{ accepted: boolean; status: ApplicationStatus }> {
    const state = application(context);
    if (state.status !== "awaiting_visit" && state.status !== "awaiting_counselor") {
      return { output: { accepted: false, status: state.status } };
    }
    const waitingForVisit = state.status === "awaiting_visit";
    applicationState.set(context, {
      ...state, status: "withdrawn", pendingDecision: undefined,
      visitCancellation: waitingForVisit ? "pending" : "already_ended",
    });
    const output = { accepted: true, status: "withdrawn" } as const;
    if (!waitingForVisit) {
      return { output, nextSteps: [StepMovement.of(FinishWithdrawal, { cancellation: "already_ended" })] };
    }
    if (!state.visitRunId) return { output };
    return {
      output,
      nextSteps: [StepMovement.of(StopApplicationVisit, { runId: state.visitRunId, visitNumber: state.visitNumber })],
      cancelingSteps: [ActivateApplicationVisit, CheckApplicationVisit, ApplyVisitResult],
    };
  }
}

declareRPCMethod(AdoptionFlow, "withdraw", { lockAttributes: [applicationState.lock()], outputCodec: decisionResultCodec });
declareRPCMethod(AdoptionFlow, "decide", {
  lockAttributes: [applicationState.lock()], inputCodec: decisionCodec, outputCodec: decisionResultCodec,
});
