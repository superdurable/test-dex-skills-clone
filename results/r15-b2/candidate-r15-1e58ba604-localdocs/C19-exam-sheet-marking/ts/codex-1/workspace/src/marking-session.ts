import {
  Attribute, AttributeMap, ExecuteFailure, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy,
  InitialAttribute, StepList, StepMovement, Timer, Wait, deadEnd, forceComplete, goTo, goToMany,
  jsonCodec, rpc,
  type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { gradingRequest, gradingResult, type GradingJob } from "./grading-job.js";
import {
  MAX_GRADING, MAX_WAITING, ONE_HOUR_MS, gradingFlowId, gradingRequestCodec,
  type GradingRequest,
} from "./model.js";

type SessionState = {
  mode: "marking" | "regrades";
  ended: boolean;
  active: GradingRequest[];
  graded: number;
  failed: number;
  waiting: number;
};

type Admission = { status: "accepted" | "ended" };

export const admissionRejection = {
  full: "QueueFull",
  inProgress: "GradingInProgress",
} as const;

function rejectAdmission(reason: (typeof admissionRejection)[keyof typeof admissionRejection]): never {
  const error = new Error(reason);
  error.name = reason;
  // A rejected admission must leave the request ID free for a later retry.
  throw error;
}
type ClaimedGrade = { job: GradingRequest; runId: string };
type FinishedGrade = { job: GradingRequest; success: boolean };

export const sessionState = new Attribute("session-state", jsonCodec<SessionState>({ typeName: "SessionState" }));
const waitingSheets = new AttributeMap("waiting-sheets", jsonCodec<GradingRequest[]>({ typeName: "WaitingSheets" }));
const queueKey = "fifo";
const jobsCodec = jsonCodec<GradingRequest[]>({ typeName: "GradingRequests" });
const claimedCodec = jsonCodec<ClaimedGrade>({ typeName: "ClaimedGrade" });
const finishedCodec = jsonCodec<FinishedGrade>({ typeName: "FinishedGrade" });

function queue(context: Context): GradingRequest[] {
  return waitingSheets.get(context, queueKey) ?? [];
}

export function initialSession(jobs: GradingRequest[], mode: SessionState["mode"]) {
  const active = jobs.slice(0, MAX_GRADING);
  const waiting = jobs.slice(MAX_GRADING);
  return {
    active,
    attributes: [
      InitialAttribute.of(sessionState, { mode, ended: false, active, graded: 0, failed: 0, waiting: waiting.length }),
      InitialAttribute.mapValue(waitingSheets, queueKey, waiting),
    ],
  };
}

// dex:group group-id:admission group-label:"Admit sheets"
// dex:explanation text:"Launch the grading jobs whose slots were reserved with the first batch."
class DispatchFirstBatch implements Step<GradingRequest[]> {
  readonly inputCodec = jobsCodec;

  getStepType(): string { return "DispatchFirstBatch"; }

  execute(_context: Context, jobs: GradingRequest[]): StepDecision {
    const [job, ...remaining] = jobs;
    if (!job) return deadEnd();
    if (remaining.length === 0) return goTo(LaunchGradingJob, job);
    return goToMany(
      StepMovement.of(LaunchGradingJob, job),
      StepMovement.of(DispatchFirstBatch, remaining),
    );
  }
}

// dex:group group-id:grading group-label:"Run grading jobs"
// dex:explanation text:"Start or recover the grading run for this reservation and save its run ID."
class LaunchGradingJob implements Step<GradingRequest> {
  readonly inputCodec = gradingRequestCodec;

  constructor(private readonly client: () => Client, private readonly gradingJob: GradingJob) {}

  getStepType(): string { return "LaunchGradingJob"; }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RetryGradingLaunch) };
  }

  async execute(_context: Context, job: GradingRequest): Promise<StepDecision> {
    const provideClient = this.client;
    const client = provideClient();
    const flowId = gradingFlowId(job.gradingNumber);

    if (job.kind === "regrade") {
      const [previous, result] = await client.getAttributes(flowId, gradingRequest, gradingResult);
      if (!previous || previous.sessionNumber !== job.sessionNumber || previous.sheetId !== job.sheetId ||
          previous.candidateNumber !== job.candidateNumber) {
        throw new Error("Grading number belongs to a different sheet");
      }
      job = {
        ...job,
        previousScore: previous.requestId === job.requestId
          ? previous.previousScore
          : result?.status === "graded" ? result.score : previous.previousScore,
      };
    }

    let runId: string;
    try {
      runId = await client.startFlow(this.gradingJob, flowId, job, {
        idReusePolicy: job.kind === "first-grade" ? IdReusePolicy.DISALLOW : IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        requestId: job.requestId,
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(gradingRequest, job)],
      });
    } catch (error) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // Every retry of this logical launch uses the same request ID, so a conflict is
      // a different run. Leave the reservation held while Dex retries the launch.
      throw new Error(`Conflicting run for grading job ${job.gradingNumber}`, { cause: error });
    }
    return goTo(AwaitGradingJob, { job, runId });
  }
}

// dex:group group-id:grading group-label:"Run grading jobs"
// dex:explanation text:"Keep the reservation and try starting the same job again after a delay."
class RetryGradingLaunch implements Step<GradingRequest> {
  readonly inputCodec = gradingRequestCodec;

  getStepType(): string { return "RetryGradingLaunch"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(60_000));
  }

  execute(_context: Context, job: GradingRequest): StepDecision {
    return goTo(LaunchGradingJob, job);
  }
}

// dex:group group-id:grading group-label:"Run grading jobs"
// dex:explanation text:"Check the claimed grading run until its terminal status and outcome are known."
class AwaitGradingJob implements Step<ClaimedGrade> {
  readonly inputCodec = claimedCodec;

  constructor(private readonly client: () => Client) {}

  getStepType(): string { return "AwaitGradingJob"; }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(RetryGradingCheck) };
  }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(2_000));
  }

  async execute(_context: Context, claim: ClaimedGrade): Promise<StepDecision> {
    const { job, runId } = claim;
    const provideClient = this.client;
    const client = provideClient();
    const flowId = gradingFlowId(job.gradingNumber);
    let info;
    try {
      info = await client.describeFlow(flowId);
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) throw error;
      return goTo(HoldUncertainSlot, job);
    }

    // The scheduler prevents regrading the number until this run's reservation is released.
    if (info.runId !== runId) throw new Error(`Claimed grading run changed for ${job.gradingNumber}`);
    if (info.status === "running") return goTo(AwaitGradingJob, claim);
    if (info.status !== "completed") return goTo(HoldUncertainSlot, job);

    const [result] = await client.getAttributes(flowId, gradingResult);
    if (!result) return goTo(HoldUncertainSlot, job);
    return goTo(ReleaseGradingSlot, { job, success: result.status === "graded" });
  }
}

// dex:group group-id:grading group-label:"Run grading jobs"
// dex:explanation text:"Resume checking the same run after a prolonged Dex read failure."
class RetryGradingCheck implements Step<ClaimedGrade> {
  readonly inputCodec = claimedCodec;

  getStepType(): string { return "RetryGradingCheck"; }

  execute(_context: Context, claim: ClaimedGrade): StepDecision {
    return goTo(AwaitGradingJob, claim);
  }
}

// dex:group group-id:grading group-label:"Run grading jobs"
// dex:explanation text:"Allow any scoring call with an uncertain outcome to finish before freeing its slot."
class HoldUncertainSlot implements Step<GradingRequest> {
  readonly inputCodec = gradingRequestCodec;

  getStepType(): string { return "HoldUncertainSlot"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(ONE_HOUR_MS));
  }

  execute(_context: Context, job: GradingRequest): StepDecision {
    return goTo(ReleaseGradingSlot, { job, success: false });
  }
}

// dex:group group-id:admission group-label:"Admit sheets"
// dex:explanation text:"Record the result and give the slot to the next waiting sheet or end the empty session."
class ReleaseGradingSlot implements Step<FinishedGrade> {
  readonly inputCodec = finishedCodec;

  getStepType(): string { return "ReleaseGradingSlot"; }

  getStepOptions(): StepOptions {
    return {
      executeLockAttributes: [sessionState.lock()],
      executeLoadAttributeMapInstances: [waitingSheets.load(queueKey)],
    };
  }

  execute(context: Context, { job, success }: FinishedGrade): StepDecision {
    const state = sessionState.get(context);
    const active = state.active.filter((reservation) => reservation.requestId !== job.requestId);
    if (active.length === state.active.length) return deadEnd();
    state.active = active;
    if (state.mode === "marking") {
      if (job.kind === "first-grade") {
        if (success) state.graded++;
        else state.failed++;
      } else if (success && job.previousScore === undefined) {
        state.graded++;
        state.failed--;
      }
    }

    const waiting = queue(context);
    const next = waiting.shift();
    if (next) {
      state.active.push(next);
      state.waiting = waiting.length;
      waitingSheets.set(context, queueKey, waiting);
      sessionState.set(context, state);
      return goTo(LaunchGradingJob, next);
    }

    state.ended = state.mode === "marking" && state.active.length === 0;
    sessionState.set(context, state);
    if (state.ended) return forceComplete();
    return deadEnd();
  }
}

export class MarkingSession implements Flow<GradingRequest[]> {
  private readonly dispatchFirstBatch = new DispatchFirstBatch();
  private readonly releaseGradingSlot = new ReleaseGradingSlot();
  private readonly holdUncertainSlot = new HoldUncertainSlot();
  private readonly retryGradingLaunch = new RetryGradingLaunch();
  private readonly retryGradingCheck = new RetryGradingCheck();
  private readonly launchGradingJob: LaunchGradingJob;
  private readonly awaitGradingJob: AwaitGradingJob;

  constructor(client: () => Client, gradingJob: GradingJob) {
    this.launchGradingJob = new LaunchGradingJob(client, gradingJob);
    this.awaitGradingJob = new AwaitGradingJob(client);
  }

  getFlowType(): string { return "MarkingSession"; }

  getSteps(): StepList<GradingRequest[]> {
    return StepList.startStep(this.dispatchFirstBatch).otherSteps(
      this.launchGradingJob, this.retryGradingLaunch, this.awaitGradingJob,
      this.retryGradingCheck, this.holdUncertainSlot, this.releaseGradingSlot,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [sessionState, waitingSheets] };
  }

  @rpc({
    inputCodec: gradingRequestCodec,
    outputCodec: jsonCodec<Admission>({ typeName: "Admission" }),
    lockAttributes: [sessionState.lock()],
    loadAttributeMapInstances: [waitingSheets.load(queueKey)],
  })
  admitSheet(context: Context, job: GradingRequest): RPCResult<Admission> {
    const state = sessionState.get(context);
    if (state.ended || (state.mode === "regrades" && job.kind === "first-grade")) {
      return { output: { status: "ended" } };
    }
    const waiting = queue(context);
    const pending = state.active.find(matchesJob) ?? waiting.find(matchesJob);
    function matchesJob(queued: GradingRequest): boolean {
      return queued.gradingNumber === job.gradingNumber;
    }
    if (pending) {
      if (pending.requestId === job.requestId) return { output: { status: "accepted" } };
      rejectAdmission(admissionRejection.inProgress);
    }
    if (state.active.length < MAX_GRADING) {
      state.active.push(job);
      sessionState.set(context, state);
      return { output: { status: "accepted" }, nextSteps: [StepMovement.of(LaunchGradingJob, job)] };
    }
    if (state.waiting === MAX_WAITING) rejectAdmission(admissionRejection.full);

    waiting.push(job);
    state.waiting = waiting.length;
    waitingSheets.set(context, queueKey, waiting);
    sessionState.set(context, state);
    return { output: { status: "accepted" } };
  }

  @rpc({
    loadAttributeMapInstances: [waitingSheets.load(queueKey)],
  })
  findPendingGrade(context: Context, { gradingNumber }: { gradingNumber: string }): RPCResult<{
    job: GradingRequest;
    status: "waiting" | "grading";
  } | null> {
    const active = sessionState.get(context).active.find((job) => job.gradingNumber === gradingNumber);
    if (active) return { output: { job: active, status: "grading" } };

    const waiting = queue(context).find((job) => job.gradingNumber === gradingNumber);
    return { output: waiting ? { job: waiting, status: "waiting" } : null };
  }
}
