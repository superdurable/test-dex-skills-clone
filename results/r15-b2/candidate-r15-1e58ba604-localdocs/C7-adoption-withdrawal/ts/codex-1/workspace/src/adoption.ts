import {
  Attribute, booleanCodec, Channel, Client, Codec, Context, Flow, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, forceComplete, goTo, IdReusePolicy,
  InitialAttribute, jsonCodec, PersistenceSchema, rpc, RPCResult, Step, StepDecision, StepList, StepMovement, stringCodec,
  Timer, Wait,
} from "@superdurable/dex";
import {
  applicationCodec, applicationFlowId, applicationVisit, CounselorDecision, pollDelay,
  sameVisit, stableKey, visitFlowId,
} from "./domain.js";
import { HomeVisitFlow, startVisit } from "./home-visit.js";

export interface Application {
  applicationNumber: string;
  applicant: string;
  animal: string;
}

const ARBITRATION_MS = 1_000;

type VisitResult = "pass" | "fail" | "cancelled" | "no_result" | "identity_conflict";
type ApplicationState = {
  application: Application;
  visitNumber: string;
  status: "waiting_for_visit" | "awaiting_counselor" | "approved" | "declined" | "withdrawn" | "error";
  visitResult?: VisitResult;
  counselorProposal?: CounselorDecision;
  visitCancellation?: "pending" | "cancelled" | "not_needed" | "unconfirmed";
  stoppedVisitNumber?: string;
};

export const applicationState = new Attribute("application-state", jsonCodec<ApplicationState>());
export const claimedVisitRun = new Attribute("claimed-visit-run", stringCodec);
const wake = new Channel("application-changed", booleanCodec);

function pending(state: ApplicationState): boolean {
  return state.status === "waiting_for_visit" || state.status === "awaiting_counselor";
}

function stopReason(context: Context): string {
  return `withdrawal:${context.runId}`;
}

function unavailable(error: unknown): boolean {
  return error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError;
}

class VisitJobs {
  constructor(readonly client: () => Client, readonly flow: HomeVisitFlow) {}

  async observe(flowId: string, runId: string) {
    try {
      const latest = await this.client().describeFlow(flowId);
      // A replacement run can only start after the claimed run has closed.
      const active = latest.runId === runId && latest.status === "running";
      if (active) return { active, state: undefined };
      const state = await this.client().invokeRPC(this.flow.readVisit, flowId, runId);
      return { active, state };
    } catch (error) {
      if (!unavailable(error)) throw error;
      return { active: false, state: undefined };
    }
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Start or claim the matching home visit and store its run ID."
class StartHomeVisit implements Step<Application> {
  readonly inputCodec = applicationCodec;

  constructor(private readonly jobs: VisitJobs) {}

  getStepType() { return "StartHomeVisit"; }

  async execute(context: Context, application: Application): Promise<StepDecision> {
    if (applicationState.get(context)!.status === "withdrawn") {
      return goTo(StopWithdrawnVisit, undefined);
    }

    const visit = applicationVisit(application);
    const flowId = visitFlowId(visit.visitNumber);
    const client = this.jobs.client();
    let runId: string;
    try {
      runId = await startVisit(client, this.jobs.flow, visit, `adoption-visit:${context.runId}`);
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      const existing = await client.describeFlow(flowId);
      const identity = await client.invokeRPC(this.jobs.flow.readVisit, flowId, existing.runId);
      if (!sameVisit(visit, identity.visit)) return goTo(ApplyVisitResult, "identity_conflict");
      runId = existing.runId;
    }

    claimedVisitRun.set(context, runId);
    return goTo(CheckHomeVisit, { startedAt: Date.now() });
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Reconcile the claimed visit until it ends or the applicant withdraws."
class CheckHomeVisit implements Step<{ startedAt: number }> {
  constructor(private readonly jobs: VisitJobs) {}

  getStepType() { return "CheckHomeVisit"; }

  waitFor(_context: Context, input: { startedAt: number }): Wait {
    return Wait.anyOf(wake.forOne(), Timer.byDuration(pollDelay(input.startedAt), "check-visit"));
  }

  async execute(context: Context, input: { startedAt: number }): Promise<StepDecision> {
    const state = applicationState.get(context)!;
    if (state.status === "withdrawn") return goTo(StopWithdrawnVisit, undefined);

    const runId = claimedVisitRun.get(context)!;
    const result = await this.jobs.observe(visitFlowId(state.visitNumber), runId);
    if (result.active) return goTo(CheckHomeVisit, input);

    const status = result.state?.status;
    if (status === "pass" || status === "fail" || status === "cancelled") {
      return goTo(ApplyVisitResult, status);
    }
    return goTo(ApplyVisitResult, "no_result");
  }
}

// dex:group group-id:visit group-label:"Home visit"
// dex:explanation text:"Give withdrawal priority before applying the home visit result."
class ApplyVisitResult implements Step<VisitResult> {
  readonly inputCodec = stringCodec as Codec<VisitResult>;

  getStepType() { return "ApplyVisitResult"; }

  getStepOptions() {
    return { executeLockAttributes: [applicationState.lock()] };
  }

  waitFor(): Wait {
    return Wait.anyOf(wake.forOne(), Timer.byDuration(ARBITRATION_MS, "visit-result-arbitration"));
  }

  execute(context: Context, visitResult: VisitResult): StepDecision {
    const state = applicationState.get(context)!;
    if (state.status === "withdrawn") return goTo(StopWithdrawnVisit, undefined);
    if (visitResult === "pass") {
      applicationState.set(context, { ...state, visitResult, status: "awaiting_counselor" });
      return goTo(AwaitCounselor, undefined);
    }

    const status = visitResult === "identity_conflict" ? "error" : "declined";
    applicationState.set(context, { ...state, visitResult, status });
    return forceComplete({ status });
  }
}

// dex:group group-id:counselor group-label:"Counselor review"
// dex:explanation text:"Wait for a counselor response or withdrawal."
class AwaitCounselor implements Step<void> {
  getStepType() { return "AwaitCounselor"; }

  waitFor(): Wait {
    return Wait.until(wake.forOne());
  }

  execute(context: Context): StepDecision {
    if (applicationState.get(context)!.status === "withdrawn") {
      return goTo(StopWithdrawnVisit, undefined);
    }
    return goTo(DecideApplication, undefined);
  }
}

// dex:group group-id:counselor group-label:"Counselor review"
// dex:explanation text:"Commit the counselor decision only if the applicant has not withdrawn."
class DecideApplication implements Step<void> {
  getStepType() { return "DecideApplication"; }

  getStepOptions() {
    return { executeLockAttributes: [applicationState.lock()] };
  }

  waitFor(): Wait {
    return Wait.anyOf(wake.forOne(), Timer.byDuration(ARBITRATION_MS, "counselor-arbitration"));
  }

  execute(context: Context): StepDecision {
    const state = applicationState.get(context)!;
    if (state.status === "withdrawn") return goTo(StopWithdrawnVisit, undefined);

    const status = state.counselorProposal === "approve" ? "approved" : "declined";
    applicationState.set(context, { ...state, status });
    return forceComplete({ status });
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Request cancellation of the claimed visit and confirm its outcome."
class StopWithdrawnVisit implements Step<void> {
  constructor(private readonly jobs: VisitJobs) {}

  getStepType() { return "StopWithdrawnVisit"; }

  async execute(context: Context): Promise<StepDecision> {
    const state = applicationState.get(context)!;
    const runId = claimedVisitRun.get(context);
    if (!runId || state.visitResult === "pass") {
      applicationState.set(context, { ...state, visitCancellation: "not_needed" });
      return forceComplete({ status: "withdrawn" });
    }

    const flowId = visitFlowId(state.visitNumber);
    const result = await this.jobs.observe(flowId, runId);
    if (result.active) {
      try {
        await this.jobs.client().invokeRPCWithOptions(
          this.jobs.flow.stopVisit, flowId, stopReason(context),
          { requestId: stopReason(context) }, runId,
        );
      } catch (error) {
        if (!unavailable(error) && !(error instanceof FlowClosingError)) throw error;
      }
      return goTo(WaitForVisitStop, undefined);
    }

    if (result.state?.stopRequestedBy === stopReason(context)) {
      if (result.state.status === "cancelled") {
        applicationState.set(context, {
          ...state, visitCancellation: "cancelled", stoppedVisitNumber: state.visitNumber,
        });
        return forceComplete({ status: "withdrawn", stoppedVisitNumber: state.visitNumber });
      }
      if (result.state.status === "stopping") {
        applicationState.set(context, { ...state, visitCancellation: "unconfirmed" });
        return forceComplete({ status: "withdrawn" });
      }
    }

    const visitCancellation = result.state ? "not_needed" : "unconfirmed";
    applicationState.set(context, { ...state, visitCancellation });
    return forceComplete({ status: "withdrawn" });
  }
}

// dex:group group-id:withdrawal group-label:"Withdrawal"
// dex:explanation text:"Wait durably for the visit cancellation to settle."
class WaitForVisitStop implements Step<void> {
  getStepType() { return "WaitForVisitStop"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(1_000, "check-visit-stop"));
  }

  execute(): StepDecision {
    return goTo(StopWithdrawnVisit, undefined);
  }
}

export class AdoptionFlow implements Flow<Application> {
  private readonly startHomeVisit: StartHomeVisit;
  private readonly checkHomeVisit: CheckHomeVisit;
  private readonly applyVisitResult = new ApplyVisitResult();
  private readonly awaitCounselor = new AwaitCounselor();
  private readonly decideApplication = new DecideApplication();
  private readonly stopWithdrawnVisit: StopWithdrawnVisit;
  private readonly waitForVisitStop = new WaitForVisitStop();

  constructor(client: () => Client, visits: HomeVisitFlow) {
    const jobs = new VisitJobs(client, visits);
    this.startHomeVisit = new StartHomeVisit(jobs);
    this.checkHomeVisit = new CheckHomeVisit(jobs);
    this.stopWithdrawnVisit = new StopWithdrawnVisit(jobs);
  }

  getFlowType() { return "AdoptionFlow"; }

  getSteps(): StepList<Application> {
    return StepList.startStep(this.startHomeVisit).otherSteps(
      this.checkHomeVisit, this.applyVisitResult, this.awaitCounselor, this.decideApplication,
      this.stopWithdrawnVisit, this.waitForVisitStop,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [applicationState, claimedVisitRun], channels: [wake] };
  }

  @rpc({ outputCodec: booleanCodec, lockAttributes: [applicationState.lock()] })
  withdraw(context: Context): RPCResult<boolean> {
    const state = applicationState.get(context)!;
    if (state.status === "withdrawn") return { output: true };
    if (!pending(state)) return { output: false };

    applicationState.set(context, { ...state, status: "withdrawn", visitCancellation: "pending" });
    if (!claimedVisitRun.get(context)) {
      // The start Step still owns any in-flight start and must commit its claim.
      wake.publish(context, true);
      return { output: true };
    }
    return {
      output: true,
      cancelingSteps: [CheckHomeVisit, ApplyVisitResult, AwaitCounselor, DecideApplication],
      nextSteps: [StepMovement.of(StopWithdrawnVisit, undefined)],
    };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec, lockAttributes: [applicationState.lock()] })
  submitDecision(context: Context, counselorProposal: CounselorDecision): RPCResult<boolean> {
    const state = applicationState.get(context)!;
    if (state.status !== "awaiting_counselor") return { output: false };
    if (counselorProposal !== "approve" && counselorProposal !== "decline") return { output: false };
    if (state.counselorProposal) return { output: state.counselorProposal === counselorProposal };

    applicationState.set(context, { ...state, counselorProposal });
    wake.publish(context, true);
    return { output: true };
  }
}

export function startApplication(client: Client, flow: AdoptionFlow, application: Application): Promise<string> {
  return client.startFlow(flow, applicationFlowId(application.applicationNumber), application, {
    requestId: `application:${stableKey([application])}`,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [
      InitialAttribute.of(applicationState, {
        application, visitNumber: applicationVisit(application).visitNumber, status: "waiting_for_visit",
      }),
    ],
  });
}
