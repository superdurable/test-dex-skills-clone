import {
  Attribute, AttributeMap, type Client, type Context, deadEnd, declareRPCMethod,
  type Flow, FlowNotFoundError, forceComplete, goTo, goToMany, IdReusePolicy,
  InitialAttribute, jsonCodec, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, StepList, StepMovement, type StepOptions, Timer, Wait,
} from "@superdurable/dex";
import { gradingJob, type GradingJobFlow, gradingResult, hasBeenGraded } from "./grading.js";
import { gradingId, MAX_GRADING, MAX_WAITING, SCORING_TIMEOUT_MS, sessionId, type GradingJob } from "./model.js";

export interface SessionProgress {
  readonly session_number: string;
  readonly status: "open" | "ended";
  readonly graded: number;
  readonly being_graded: number;
  readonly waiting: number;
  readonly failed: number;
}

type Admission = "accepted" | "full" | "busy";
type GradeOutcome = "graded" | "failed" | "superseded";
type FinishInput = { readonly job: GradingJob; readonly outcome: GradeOutcome };
type AwaitInput = { readonly job: GradingJob; readonly runId: string };

export const sessionProgress = new Attribute("session-progress", jsonCodec<SessionProgress>());
export const admissions = new AttributeMap("admissions", jsonCodec<{ accepted: true }>());
const queue = new Attribute("waiting-queue", jsonCodec<readonly GradingJob[]>());
const active = new Attribute("active-grading-numbers", jsonCodec<readonly string[]>());
const sessionLock = sessionProgress.lock();

export function initialSession(jobs: readonly GradingJob[]) {
  const starting = jobs.slice(0, MAX_GRADING);
  const waiting = jobs.slice(MAX_GRADING);
  const progress: SessionProgress = {
    session_number: jobs[0].session_number,
    status: "open",
    graded: 0,
    being_graded: starting.length,
    waiting: waiting.length,
    failed: 0,
  };
  return {
    starting,
    attributes: [
      InitialAttribute.of(sessionProgress, progress),
      InitialAttribute.of(queue, waiting),
      InitialAttribute.of(active, starting.map(job => job.grading_number)),
    ],
  };
}

// dex:group group-id:admission group-label:"Admission"
// dex:explanation text:"Start the grading jobs that received the first scoring slots."
class OpenSession implements Step<readonly GradingJob[]> {
  getStepType(): string { return "OpenSession"; }

  execute(_context: Context, jobs: readonly GradingJob[]): StepDecision {
    return goToMany(...jobs.map(job => StepMovement.of(StartGrading, job)));
  }
}

// dex:group group-id:dispatch group-label:"Grading dispatch"
// dex:explanation text:"Start or recover the independently tracked grading run for a reserved slot."
class StartGrading implements Step<GradingJob> {
  constructor(
    private readonly client: () => Client,
    private readonly gradingFlow: GradingJobFlow,
  ) {}

  getStepType(): string { return "StartGrading"; }

  async execute(_context: Context, job: GradingJob): Promise<StepDecision> {
    const getClient = this.client;
    const client = getClient();
    const id = gradingId(job.grading_number);
    const latest = await client.describeFlow(id).catch((error: unknown) => {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    });

    if (latest) {
      const [existing] = await client.getAttributes(id, gradingJob);
      if (existing?.request_id === job.request_id) {
        return goTo(AwaitGrading, { job, runId: latest.runId });
      }
      if (latest.runId !== job.previous_run_id) {
        return goTo(FinishGrading, { job, outcome: "superseded" });
      }
    }

    const runId = await client.startFlow(this.gradingFlow, id, job, {
      idReusePolicy: job.previous_run_id ? IdReusePolicy.ALLOW_IF_NOT_RUNNING : IdReusePolicy.DISALLOW,
      ignoreAlreadyStarted: true,
      requestId: job.request_id,
      attributes: [
        InitialAttribute.of(gradingJob, job),
        InitialAttribute.of(hasBeenGraded, { value: job.previously_graded === true }),
      ],
    });
    return goTo(AwaitGrading, { job, runId });
  }
}

// dex:group group-id:dispatch group-label:"Grading dispatch"
// dex:explanation text:"Wait durably and reconcile the exact grading run before releasing its license slot."
class AwaitGrading implements Step<AwaitInput> {
  constructor(private readonly client: () => Client) {}

  getStepType(): string { return "AwaitGrading"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(1_000));
  }

  async execute(_context: Context, input: AwaitInput): Promise<StepDecision> {
    const getClient = this.client;
    const client = getClient();
    const id = gradingId(input.job.grading_number);
    const run = await client.describeFlow(id);
    if (run.runId !== input.runId) {
      throw new Error("A reserved grading run changed unexpectedly");
    }

    if (run.status === "running") return goTo(AwaitGrading, input);

    const [grade] = await client.getAttributes(id, gradingResult);
    if (!grade) return goTo(SettleMissingGrade, input.job);
    return goTo(FinishGrading, { job: input.job, outcome: grade.status });
  }
}

// dex:group group-id:dispatch group-label:"Grading dispatch"
// dex:explanation text:"Allow a possibly outstanding scoring call to finish when its grading run has no outcome."
class SettleMissingGrade implements Step<GradingJob> {
  getStepType(): string { return "SettleMissingGrade"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(SCORING_TIMEOUT_MS));
  }

  execute(_context: Context, job: GradingJob): StepDecision {
    return goTo(FinishGrading, { job, outcome: "failed" });
  }
}

// dex:group group-id:settlement group-label:"Settlement"
// dex:explanation text:"Record the outcome and refill the slot or close the session if it is empty."
class FinishGrading implements Step<FinishInput> {
  getStepType(): string { return "FinishGrading"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [sessionLock] };
  }

  execute(context: Context, { job, outcome }: FinishInput): StepDecision {
    const progress = sessionProgress.get(context);
    const [next, ...remaining] = queue.get(context);
    const reserved = active.get(context).filter(number => number !== job.grading_number);
    if (next) reserved.push(next.grading_number);

    const newGrade = outcome === "graded" && !job.previously_graded;
    const failedInitialGrade = outcome === "failed" && !job.previous_run_id;
    const recoveredGrade = newGrade && !!job.previous_run_id && context.flowId === sessionId(job.session_number);
    const updated: SessionProgress = {
      ...progress,
      status: reserved.length ? "open" : "ended",
      graded: progress.graded + Number(newGrade),
      being_graded: reserved.length,
      waiting: remaining.length,
      failed: progress.failed + Number(failedInitialGrade) - Number(recoveredGrade),
    };
    active.set(context, reserved);
    sessionProgress.set(context, updated);
    if (next) {
      queue.set(context, remaining);
      return goTo(StartGrading, next);
    }
    if (updated.status === "ended") return forceComplete(updated);
    return deadEnd();
  }
}

export class MarkingSessionFlow implements Flow<readonly GradingJob[]> {
  private readonly openSession = new OpenSession();
  private readonly startGrading: StartGrading;
  private readonly awaitGrading: AwaitGrading;
  private readonly settleMissingGrade = new SettleMissingGrade();
  private readonly finishGrading = new FinishGrading();

  constructor(client: () => Client, gradingFlow: GradingJobFlow) {
    this.startGrading = new StartGrading(client, gradingFlow);
    this.awaitGrading = new AwaitGrading(client);
  }

  getFlowType(): string { return "MarkingSessionFlow"; }

  getSteps(): StepList<readonly GradingJob[]> {
    return StepList.startStep(this.openSession).otherSteps(
      this.startGrading, this.awaitGrading, this.settleMissingGrade, this.finishGrading,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [sessionProgress, queue, active, admissions] };
  }

  admitSheet(context: Context, job: GradingJob): RPCResult<{ result: Admission }> {
    const progress = sessionProgress.get(context);
    const reserved = active.get(context);
    const waiting = queue.get(context);
    if (admissions.get(context, job.request_id)) {
      return { output: { result: "accepted" } };
    }
    if (reserved.includes(job.grading_number) ||
        (job.previous_run_id && waiting.some(item => item.grading_number === job.grading_number))) {
      return { output: { result: "busy" } };
    }
    if (reserved.length < MAX_GRADING) {
      active.set(context, [...reserved, job.grading_number]);
      sessionProgress.set(context, { ...progress, being_graded: reserved.length + 1 });
      admissions.set(context, job.request_id, { accepted: true });
      return { output: { result: "accepted" }, nextSteps: [StepMovement.of(StartGrading, job)] };
    }
    if (waiting.length === MAX_WAITING) {
      return { output: { result: "full" } };
    }
    queue.set(context, [...waiting, job]);
    sessionProgress.set(context, { ...progress, waiting: waiting.length + 1 });
    admissions.set(context, job.request_id, { accepted: true });
    return { output: { result: "accepted" } };
  }
}

declareRPCMethod(MarkingSessionFlow, "admitSheet", { lockAttributes: [sessionLock] });
