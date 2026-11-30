import {
  Attribute, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, InitialAttribute, StepList, StepMovement, Timer, Wait,
  deadEnd, declareRPCMethod, forceComplete, goTo, jsonCodec,
} from "@superdurable/dex";
import type { Client, Context, Flow, RPCResult, Step, StepDecision } from "@superdurable/dex";
import { startVisit, visitFlowId, visitOutcome } from "./home-visit.js";
import type { HomeVisitFlow, VisitOutcome, VisitState } from "./home-visit.js";
import type { VisitDetails } from "./visit-service.js";

export interface ApplicationDetails {
  applicationNumber: string;
  applicant: string;
  animal: string;
}

export type CounselorDecision = "approve" | "decline";
type ApplicationStatus =
  | "starting_visit" | "home_visit" | "awaiting_counselor" | "decision_pending"
  | "approved" | "declined" | "withdrawing" | "withdrawn" | "error";

export interface ApplicationState extends ApplicationDetails {
  status: ApplicationStatus;
  visitNumber: string;
  visitRunId?: string;
  visitOutcome?: VisitOutcome;
  counselorDecision?: CounselorDecision;
  stoppedVisitNumber?: string;
  visitCancellationFailed?: boolean;
  error?: string;
}

type Candidate =
  | { kind: "visit"; outcome: VisitOutcome }
  | { kind: "counselor"; decision: CounselorDecision };

const applicationState = new Attribute("adoptionApplication", jsonCodec<ApplicationState>());
const applicationLock = applicationState.lock();
const transitionOptions = { executeLockAttributes: [applicationLock] };
const PRIORITY_WINDOW_MS = 1_000;

export function adoptionFlowId(applicationNumber: string) {
  return `adoption-${applicationNumber}`;
}

function isClosed(status: ApplicationStatus) {
  return status === "approved" || status === "declined" || status === "withdrawn" || status === "error";
}

type ClientProvider = () => Client;
type VisitResult = VisitState & { runId: string };

async function readClaimedVisit(client: Client, visit: HomeVisitFlow, state: ApplicationState) {
  const flowId = visitFlowId(state.visitNumber);
  try {
    const result = await client.invokeRPC(visit.readRun, flowId, state.visitRunId);
    if (visitOutcome(result.status)) return result;
    const latest = await client.describeFlow(flowId);
    if (latest.runId !== result.runId || latest.status !== "running") {
      // A visit killed through Dex administration can close before it records its result.
      // A second exact read also covers a normal close between the two reads.
      const closed = await client.invokeRPC(visit.readRun, flowId, result.runId);
      return visitOutcome(closed.status) ? closed : undefined;
    }
    return result;
  } catch (error) {
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
      return undefined;
    }
    throw error;
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Start or claim the matching independent visit and keep its exact run ID."
class StartApplicationVisit implements Step<void> {
  constructor(private readonly provideClient: ClientProvider, private readonly visit: HomeVisitFlow) {}
  getStepType() { return "StartApplicationVisit"; }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = applicationState.get(context);
    if (state.status === "withdrawing") return goTo(FinishWithdrawal, { unstarted: true });
    const { visitNumber, applicationNumber, applicant, animal } = state;
    const provideClient = this.provideClient;
    const client = provideClient();
    const visit: VisitDetails = { visitNumber, applicationNumber, applicant, animal };
    let runId: string;
    try {
      runId = await startVisit(client, this.visit, visit, `adoption-start:${context.runId}`);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const existing = await client.invokeRPC(this.visit.readRun, visitFlowId(visitNumber));
      if (
        existing.applicationNumber !== applicationNumber || existing.applicant !== applicant ||
        existing.animal !== animal
      ) {
        return goTo(LinkApplicationVisit, { error: "Visit number belongs to a different request" });
      }
      runId = existing.runId;
    }
    return goTo(LinkApplicationVisit, { runId });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Persist the visit claim and route any withdrawal received during startup."
class LinkApplicationVisit implements Step<{ runId: string } | { error: string }> {
  getStepType() { return "LinkApplicationVisit"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context, result: { runId: string } | { error: string }) {
    const state = applicationState.get(context);
    if ("error" in result) {
      const closed: ApplicationState = {
        ...state, status: state.status === "withdrawing" ? "withdrawn" : "error", error: result.error,
      };
      applicationState.set(context, closed);
      return forceComplete(closed);
    }
    const linked = { ...state, visitRunId: result.runId };
    if (state.status === "withdrawing") {
      applicationState.set(context, linked);
      return goTo(RequestVisitStop, undefined);
    }
    applicationState.set(context, { ...linked, status: "home_visit" });
    return goTo(CheckApplicationVisit, undefined);
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Reconcile the terminal result of the claimed visit run."
class CheckApplicationVisit implements Step<void> {
  constructor(
    private readonly provideClient: ClientProvider,
    private readonly visit: HomeVisitFlow,
    private readonly intervalMs: number,
  ) {}
  getStepType() { return "CheckApplicationVisit"; }
  waitFor() { return Wait.until(Timer.byDuration(this.intervalMs, "application-visit-poll")); }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = applicationState.get(context);
    const provideClient = this.provideClient;
    const result = await readClaimedVisit(provideClient(), this.visit, state);
    const outcome = result ? visitOutcome(result.status) : "error";
    if (!outcome) return goTo(CheckApplicationVisit, undefined);
    return goTo(ResolveApplication, { kind: "visit", outcome });
  }
}

// dex:group group-id:decision group-label:"Application decision"
// dex:explanation text:"Allow concurrent withdrawals to arrive before committing a result."
class ResolveApplication implements Step<Candidate> {
  getStepType() { return "ResolveApplication"; }
  getStepOptions() { return transitionOptions; }
  waitFor() { return Wait.until(Timer.byDuration(PRIORITY_WINDOW_MS, "withdrawal-priority")); }

  execute(context: Context, candidate: Candidate) {
    const state = applicationState.get(context);
    if (candidate.kind === "visit") {
      if (state.status !== "home_visit") return deadEnd();
      const updated: ApplicationState = {
        ...state,
        visitOutcome: candidate.outcome,
        status: candidate.outcome === "pass" ? "awaiting_counselor" : "declined",
      };
      if (candidate.outcome === "error") {
        updated.status = "error";
        updated.error = "Home visit ended without a usable result";
      }
      applicationState.set(context, updated);
      if (updated.status === "awaiting_counselor") return deadEnd();
      return forceComplete(updated);
    }
    if (state.status !== "decision_pending") return deadEnd();
    const closed: ApplicationState = {
      ...state, status: candidate.decision === "approve" ? "approved" : "declined",
    };
    applicationState.set(context, closed);
    return forceComplete(closed);
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Request a cooperative stop on the exact claimed visit run."
class RequestVisitStop implements Step<void> {
  constructor(private readonly provideClient: ClientProvider, private readonly visit: HomeVisitFlow) {}
  getStepType() { return "RequestVisitStop"; }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = applicationState.get(context);
    try {
      const provideClient = this.provideClient;
      await provideClient().invokeRPCWithOptions(
        this.visit.stop, visitFlowId(state.visitNumber),
        { requestId: `withdrawal-stop:${context.runId}` }, state.visitRunId,
      );
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) {
        throw error;
      }
    }
    return goTo(AwaitVisitStop, undefined);
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Wait for proof of cancellation or for the visit's existing terminal outcome."
class AwaitVisitStop implements Step<void> {
  constructor(
    private readonly provideClient: ClientProvider,
    private readonly visit: HomeVisitFlow,
    private readonly intervalMs: number,
  ) {}
  getStepType() { return "AwaitVisitStop"; }
  waitFor() { return Wait.until(Timer.byDuration(this.intervalMs, "visit-stop-poll")); }

  async execute(context: Context, _input: void): Promise<StepDecision> {
    const state = applicationState.get(context);
    const provideClient = this.provideClient;
    const result = await readClaimedVisit(provideClient(), this.visit, state);
    if (result && !visitOutcome(result.status)) return goTo(AwaitVisitStop, undefined);
    return goTo(FinishWithdrawal, { result });
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Close the application and retain the visit number when cancellation is confirmed."
class FinishWithdrawal implements Step<{ result?: VisitResult; unstarted?: boolean }> {
  getStepType() { return "FinishWithdrawal"; }
  getStepOptions() { return transitionOptions; }

  execute(context: Context, { result, unstarted }: { result?: VisitResult; unstarted?: boolean }) {
    const state = applicationState.get(context);
    const closed: ApplicationState = { ...state, status: "withdrawn" };
    if (result) closed.visitOutcome = visitOutcome(result.status);
    if (result?.cancellationConfirmed || result?.status === "cancelled") {
      closed.stoppedVisitNumber = state.visitNumber;
    } else if (!unstarted && (!result || result.status === "error")) {
      closed.visitCancellationFailed = true;
    }
    applicationState.set(context, closed);
    return forceComplete(closed);
  }
}

type DecisionReply = { accepted: boolean; status: ApplicationStatus };

export class AdoptionFlow implements Flow<void> {
  private readonly startVisit: StartApplicationVisit;
  private readonly linkVisit = new LinkApplicationVisit();
  private readonly checkVisit: CheckApplicationVisit;
  private readonly resolve = new ResolveApplication();
  private readonly requestStop: RequestVisitStop;
  private readonly awaitStop: AwaitVisitStop;
  private readonly finishWithdrawal = new FinishWithdrawal();

  constructor(client: ClientProvider, visit: HomeVisitFlow, pollIntervalMs: number) {
    this.startVisit = new StartApplicationVisit(client, visit);
    this.checkVisit = new CheckApplicationVisit(client, visit, pollIntervalMs);
    this.requestStop = new RequestVisitStop(client, visit);
    this.awaitStop = new AwaitVisitStop(client, visit, pollIntervalMs);
  }

  getFlowType() { return "AdoptionApplication"; }
  getPersistenceSchema() { return { attributes: [applicationState] }; }

  getSteps() {
    return StepList.startStep<void>(this.startVisit).otherSteps(
      this.linkVisit, this.checkVisit, this.resolve, this.requestStop, this.awaitStop, this.finishWithdrawal,
    );
  }

  decide(context: Context, input: { decision: CounselorDecision }): RPCResult<DecisionReply> {
    const state = applicationState.get(context);
    if (state.status !== "awaiting_counselor") {
      const accepted = state.status === "decision_pending" && input.decision === state.counselorDecision;
      return { output: { accepted, status: state.status } };
    }
    applicationState.set(context, {
      ...state, status: "decision_pending", counselorDecision: input.decision,
    });
    return {
      output: { accepted: true, status: "decision_pending" },
      nextSteps: [StepMovement.of(ResolveApplication, { kind: "counselor", decision: input.decision })],
    };
  }

  withdraw(context: Context): RPCResult<DecisionReply> {
    const state = applicationState.get(context);
    if (state.status === "withdrawing") return { output: { accepted: true, status: state.status } };
    if (isClosed(state.status)) return { output: { accepted: false, status: state.status } };
    applicationState.set(context, { ...state, status: "withdrawing", counselorDecision: undefined });
    if (!state.visitRunId) return { output: { accepted: true, status: "withdrawing" } };
    return {
      output: { accepted: true, status: "withdrawing" },
      cancelingSteps: [CheckApplicationVisit, ResolveApplication],
      nextSteps: [StepMovement.of(RequestVisitStop, undefined)],
    };
  }
}

declareRPCMethod(AdoptionFlow, "decide", {
  lockAttributes: [applicationLock],
  inputCodec: jsonCodec<{ decision: CounselorDecision }>({
    decode(value) {
      if (value && typeof value === "object" && "decision" in value) {
        const { decision } = value;
        if (decision === "approve" || decision === "decline") return { decision };
      }
      throw new Error('Expected decision "approve" or "decline"');
    },
  }),
});
declareRPCMethod(AdoptionFlow, "withdraw", { lockAttributes: [applicationLock] });

export function startAdoption(client: Client, flow: AdoptionFlow, details: ApplicationDetails, requestId: string) {
  const state: ApplicationState = {
    ...details, status: "starting_visit", visitNumber: `adoption-${details.applicationNumber}`,
  };
  return client.startFlow(flow, adoptionFlowId(details.applicationNumber), undefined, {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [InitialAttribute.of(applicationState, state)],
  });
}

export async function readAdoption(client: Client, flowId: string) {
  const [state] = await client.getAttributes(flowId, applicationState);
  return state;
}
