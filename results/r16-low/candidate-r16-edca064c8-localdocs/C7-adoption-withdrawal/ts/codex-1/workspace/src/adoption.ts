import {
  Attribute, deadEnd, forceComplete, goTo, IdReusePolicy, InitialAttribute, jsonCodec,
  rpc, StepList, StepMovement, Timer, voidCodec, Wait,
} from "@superdurable/dex";
import type {
  Context, Flow, PersistenceSchema, RPCResult, StartFlowOptions, Step,
  StepDecision, StepOptions,
} from "@superdurable/dex";
import { isProviderVisitNumber } from "./visit-service.js";
import type { VisitOutcome } from "./home-visit.js";
import type { VisitJobs } from "./visit-jobs.js";

export interface Application {
  applicationNumber: string;
  applicant: string;
  animal: string;
}

export type CounselorDecision = "approve" | "decline";
type AdoptionVisitOutcome = VisitOutcome | "unavailable" | "number_conflict";

export interface ApplicationState extends Application {
  status: "starting_visit" | "awaiting_home_visit" | "awaiting_counselor"
    | "approved" | "declined" | "withdrawn";
  visitNumber: string;
  visitRunId?: string;
  visitOutcome?: AdoptionVisitOutcome;
  proposedDecision?: CounselorDecision;
  withdrawalCleanup?: "pending" | "complete" | "unconfirmed";
  stoppedVisitNumber?: string;
}

type Admission = { runId: string } | { outcome: "skipped" | "number_conflict" };
type Observation = { outcome: AdoptionVisitOutcome };

export const applicationState = new Attribute("applicationState", jsonCodec<ApplicationState>());
const stateLock = [applicationState.lock()];
const writeStateOptions: StepOptions = { executeLockAttributes: stateLock };
const ARBITRATION_MS = 1_000;
const CHECK_VISIT_MS = 2_000;

export function adoptionFlowId(applicationNumber: string): string {
  return "adoption-" + Buffer.from(applicationNumber).toString("base64url");
}

function visitNumberFor(applicationNumber: string): string {
  const visitNumber = "adoption:" + applicationNumber;
  return isProviderVisitNumber(visitNumber)
    ? visitNumber : "adoption-encoded:" + Buffer.from(applicationNumber).toString("base64url");
}

export function adoptionStartOptions(application: Application, requestId: string): StartFlowOptions {
  return {
    requestId,
    ignoreAlreadyStarted: true,
    idReusePolicy: IdReusePolicy.DISALLOW,
    attributes: [InitialAttribute.of(applicationState, {
      ...application,
      status: "starting_visit",
      visitNumber: visitNumberFor(application.applicationNumber),
    })],
  };
}

function requireApplication(context: Context): ApplicationState {
  const state = applicationState.get(context);
  if (!state) throw new Error("Application state is missing");
  return state;
}

function requireVisitRunId(state: ApplicationState): string {
  if (!state.visitRunId) throw new Error("Application has no tracked visit run");
  return state.visitRunId;
}

// dex:group group-id:start group-label:"Start home visit"
// dex:explanation text:"Start a top-level visit or claim a matching visit already started by a partner."
class StartHomeVisit implements Step<Application> {
  readonly inputCodec = jsonCodec<Application>();
  constructor(private readonly visits: VisitJobs) {}
  getStepType() { return "StartHomeVisit"; }

  async execute(context: Context, application: Application): Promise<StepDecision> {
    const state = requireApplication(context);
    const visit = { ...application, visitNumber: state.visitNumber };
    if (state.status === "withdrawn") {
      const existing = await this.visits.findMatching(visit);
      if (existing) return goTo(BindVisit, { runId: existing.runId });
      return goTo(BindVisit, { outcome: "skipped" });
    }

    const run = await this.visits.claim(visit, `adoption-visit:${context.runId}`);
    if (!run) return goTo(BindVisit, { outcome: "number_conflict" });
    return goTo(BindVisit, { runId: run.runId });
  }
}

// dex:group group-id:bind group-label:"Record tracked visit"
// dex:explanation text:"Store the exact visit run and route a concurrent withdrawal to cleanup."
class BindVisit implements Step<Admission> {
  readonly inputCodec = jsonCodec<Admission>();
  getStepType() { return "BindVisit"; }
  getStepOptions() { return writeStateOptions; }

  execute(context: Context, admission: Admission): StepDecision {
    const state = requireApplication(context);
    if ("runId" in admission) {
      if (state.status === "withdrawn") {
        applicationState.set(context, { ...state, visitRunId: admission.runId });
        return goTo(StopTrackedVisit, undefined);
      }
      applicationState.set(context, { ...state, status: "awaiting_home_visit", visitRunId: admission.runId });
      return goTo(CheckHomeVisit, undefined);
    }
    if (state.status === "withdrawn") {
      applicationState.set(context, { ...state, withdrawalCleanup: "complete" });
      return forceComplete({ status: "withdrawn" });
    }
    return goTo(ApplyVisitResult, { outcome: "number_conflict" });
  }
}

// dex:group group-id:check group-label:"Await visit result"
// dex:explanation text:"Reconcile the tracked run and wait again while its visit remains in progress."
class CheckHomeVisit implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly visits: VisitJobs) {}
  getStepType() { return "CheckHomeVisit"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(CHECK_VISIT_MS, "tracked-visit-poll")); }

  async execute(context: Context): Promise<StepDecision> {
    const state = requireApplication(context);
    const outcome = await this.visits.outcome({
      visitNumber: state.visitNumber,
      runId: requireVisitRunId(state),
    });
    if (!outcome) return goTo(CheckHomeVisit, undefined);
    return goTo(ApplyVisitResult, { outcome });
  }
}

// dex:group group-id:result group-label:"Apply visit result"
// dex:explanation text:"Give concurrent withdrawal priority before recording the visit result."
class ApplyVisitResult implements Step<Observation> {
  readonly inputCodec = jsonCodec<Observation>();
  getStepType() { return "ApplyVisitResult"; }
  getStepOptions() { return writeStateOptions; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(ARBITRATION_MS, "visit-result-window")); }

  execute(context: Context, { outcome }: Observation): StepDecision {
    const state = requireApplication(context);
    if (state.status === "withdrawn") {
      if (state.visitRunId) return deadEnd();
      applicationState.set(context, { ...state, visitOutcome: outcome, withdrawalCleanup: "complete" });
      return forceComplete({ status: "withdrawn" });
    }

    if (outcome === "pass") {
      applicationState.set(context, { ...state, status: "awaiting_counselor", visitOutcome: outcome });
      return deadEnd();
    }
    applicationState.set(context, { ...state, status: "declined", visitOutcome: outcome });
    return forceComplete({ status: "declined" });
  }
}

// dex:group group-id:review group-label:"Finalize counselor decision"
// dex:explanation text:"Commit the proposed counselor decision after the withdrawal window."
class FinalizeDecision implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "FinalizeDecision"; }
  getStepOptions() { return writeStateOptions; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(ARBITRATION_MS, "counselor-decision-window")); }

  execute(context: Context): StepDecision {
    const state = requireApplication(context);
    if (state.status !== "awaiting_counselor" || !state.proposedDecision) return deadEnd();

    const { proposedDecision, ...application } = state;
    const status = proposedDecision === "approve" ? "approved" : "declined";
    applicationState.set(context, { ...application, status });
    return forceComplete({ status });
  }
}

// dex:group group-id:stop group-label:"Request visit cancellation"
// dex:explanation text:"Stop the exact tracked run if it still has a visit in progress."
class StopTrackedVisit implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly visits: VisitJobs) {}
  getStepType() { return "StopTrackedVisit"; }

  async execute(context: Context): Promise<StepDecision> {
    const state = requireApplication(context);
    const run = { visitNumber: state.visitNumber, runId: requireVisitRunId(state) };
    const outcome = await this.visits.outcome(run);
    if (outcome) return goTo(CompleteWithdrawal, { outcome });

    await this.visits.stop(run);
    return goTo(ConfirmVisitStop, undefined);
  }
}

// dex:group group-id:confirm group-label:"Confirm visit cancellation"
// dex:explanation text:"Wait for the tracked visit to confirm whether the provider cancelled it."
class ConfirmVisitStop implements Step<void> {
  readonly inputCodec = voidCodec;
  constructor(private readonly visits: VisitJobs) {}
  getStepType() { return "ConfirmVisitStop"; }
  waitFor(): Wait { return Wait.until(Timer.byDuration(CHECK_VISIT_MS, "visit-stop-poll")); }

  async execute(context: Context): Promise<StepDecision> {
    const state = requireApplication(context);
    const outcome = await this.visits.outcome({
      visitNumber: state.visitNumber,
      runId: requireVisitRunId(state),
    });
    if (!outcome) return goTo(ConfirmVisitStop, undefined);
    return goTo(CompleteWithdrawal, { outcome });
  }
}

// dex:group group-id:complete-withdrawal group-label:"Record withdrawal result"
// dex:explanation text:"Save the confirmed stopped visit number and close the withdrawn application."
class CompleteWithdrawal implements Step<Observation> {
  readonly inputCodec = jsonCodec<Observation>();
  getStepType() { return "CompleteWithdrawal"; }
  getStepOptions() { return writeStateOptions; }

  execute(context: Context, { outcome }: Observation): StepDecision {
    const state = requireApplication(context);
    applicationState.set(context, {
      ...state,
      visitOutcome: outcome,
      withdrawalCleanup: outcome === "unavailable" ? "unconfirmed" : "complete",
      stoppedVisitNumber: outcome === "cancelled" ? state.visitNumber : undefined,
    });
    return forceComplete({ status: "withdrawn" });
  }
}

// dex:group group-id:close group-label:"Close withdrawn application"
// dex:explanation text:"Close a withdrawn application whose home visit already passed."
class CloseWithdrawal implements Step<void> {
  readonly inputCodec = voidCodec;
  getStepType() { return "CloseWithdrawal"; }
  execute(): StepDecision { return forceComplete({ status: "withdrawn" }); }
}

export type DecisionReceipt = "pending" | "not_ready" | "already_proposed" | "closed";

export class AdoptionApplicationFlow implements Flow<Application> {
  private readonly startVisit: StartHomeVisit;
  private readonly bindVisit = new BindVisit();
  private readonly checkVisit: CheckHomeVisit;
  private readonly applyVisit = new ApplyVisitResult();
  private readonly finalizeDecision = new FinalizeDecision();
  private readonly stopVisit: StopTrackedVisit;
  private readonly confirmStop: ConfirmVisitStop;
  private readonly completeWithdrawal = new CompleteWithdrawal();
  private readonly closeWithdrawal = new CloseWithdrawal();

  constructor(visits: VisitJobs) {
    this.startVisit = new StartHomeVisit(visits);
    this.checkVisit = new CheckHomeVisit(visits);
    this.stopVisit = new StopTrackedVisit(visits);
    this.confirmStop = new ConfirmVisitStop(visits);
  }

  getFlowType() { return "AdoptionApplication"; }

  getSteps(): StepList<Application> {
    return StepList.startStep(this.startVisit).otherSteps(
      this.bindVisit, this.checkVisit, this.applyVisit, this.finalizeDecision, this.stopVisit,
      this.confirmStop, this.completeWithdrawal, this.closeWithdrawal,
    );
  }

  getPersistenceSchema(): PersistenceSchema { return { attributes: [applicationState] }; }

  @rpc({ inputCodec: jsonCodec<{ decision: CounselorDecision }>(), outputCodec: jsonCodec<{ receipt: DecisionReceipt }>(), lockAttributes: stateLock })
  proposeDecision(context: Context, { decision }: { decision: CounselorDecision }): RPCResult<{ receipt: DecisionReceipt }> {
    const state = requireApplication(context);
    if (decision !== "approve" && decision !== "decline") throw new Error("Invalid counselor decision");

    if (state.status === "withdrawn" || state.status === "approved" || state.status === "declined") {
      return { output: { receipt: "closed" } };
    }
    if (state.status !== "awaiting_counselor") return { output: { receipt: "not_ready" } };
    if (state.proposedDecision) {
      return { output: { receipt: state.proposedDecision === decision ? "pending" : "already_proposed" } };
    }

    applicationState.set(context, { ...state, proposedDecision: decision });
    return { output: { receipt: "pending" }, nextSteps: [StepMovement.of(FinalizeDecision, undefined)] };
  }

  @rpc({ outputCodec: jsonCodec<ApplicationState>(), lockAttributes: stateLock })
  withdraw(context: Context): RPCResult<ApplicationState> {
    const state = requireApplication(context);
    if (state.status === "withdrawn" || state.status === "approved" || state.status === "declined") {
      return { output: state };
    }

    const needsCleanup = state.status !== "awaiting_counselor";
    const withdrawn: ApplicationState = {
      ...state, status: "withdrawn", proposedDecision: undefined,
      withdrawalCleanup: needsCleanup ? "pending" : "complete",
    };
    applicationState.set(context, withdrawn);

    if (!needsCleanup) {
      return {
        output: withdrawn, cancelingSteps: [FinalizeDecision],
        nextSteps: [StepMovement.of(CloseWithdrawal, undefined)],
      };
    }
    if (!state.visitRunId && state.status === "starting_visit") {
      // The start may have made its external call. Its successor will bind and stop it.
      // A number conflict leaves an ApplyVisitResult step to close the withdrawal.
      return { output: withdrawn };
    }
    return {
      output: withdrawn, cancelingSteps: [CheckHomeVisit, ApplyVisitResult],
      nextSteps: [StepMovement.of(StopTrackedVisit, undefined)],
    };
  }
}
