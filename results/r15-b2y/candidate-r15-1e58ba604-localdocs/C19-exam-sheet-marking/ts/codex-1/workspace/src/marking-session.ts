import {
  Attribute, AttributeMap, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  InitialAttribute, RpcLockConflictError, StepList, StepMovement, Timer, Wait, deadEnd, forceComplete,
  goTo, goToMany, jsonCodec, rpc, stringCodec, voidCodec,
  type Client, type Context, type Flow, type PersistenceSchema, type RPCResult, type Step,
  type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { attemptOutcomes, initialGradeAttributes, jobState, type GradingJobFlow } from "./grading-job.js";
import { dispatcherId, fingerprint, gradeFlowId, GRADING_SLOTS, HOUR_MS, WAITING_CAPACITY } from "./model.js";
import type { Assignment, Notice, Work } from "./model.js";

type Kind = "marking" | "regrades";

export interface Progress {
  kind: Kind;
  status: "open" | "ended";
  graded: number;
  failed: number;
  beingGraded: number;
  waiting: number;
  regraded: number;
  regradeFailed: number;
}

export type Admission = { status: "accepted" | "full" | "conflict" | "closed" };

export const progress = new Attribute("session-progress", jsonCodec<Progress>());
export const finalProgress = new Attribute("final-marking-progress", jsonCodec<Progress>());
export const admissions = new AttributeMap("sheet-admissions", stringCodec);
const activeSheets = new Attribute("active-sheets", jsonCodec<Work[]>());
const waitingSheets = new Attribute("waiting-sheets", jsonCodec<Work[]>());
const workCodec = jsonCodec<Work>();
const batchCodec = jsonCodec<Work[]>();
const noticeCodec = jsonCodec<Notice>();
type Archive = { sessionNumber: string; snapshot: Progress };
const archiveCodec = jsonCodec<Archive>();
interface SessionArchiveStore {
  save(archive: Archive): Promise<string>;
}
const sessionLock = progress.lock();

export function initialSessionState(kind: Kind, batch: Work[]) {
  const active = batch.slice(0, GRADING_SLOTS);
  const waiting = batch.slice(GRADING_SLOTS);
  return {
    active,
    attributes: [
      InitialAttribute.of(progress, {
        kind, status: "open", graded: 0, failed: 0, regraded: 0, regradeFailed: 0,
        beingGraded: active.length, waiting: waiting.length,
      }),
      InitialAttribute.of(activeSheets, active),
      InitialAttribute.of(waitingSheets, waiting),
      ...batch.map(work => InitialAttribute.mapValue(admissions, work.attemptId, fingerprint(work))),
    ],
  };
}

export async function startRegradeDispatcher(
  client: Client, flow: MarkingSessionFlow, archive: Archive,
): Promise<string> {
  const id = dispatcherId(archive.sessionNumber, "regrades");
  const { active, attributes } = initialSessionState("regrades", []);
  await client.startFlow(flow, id, active, {
    attributes: [...attributes, InitialAttribute.of(finalProgress, archive.snapshot)],
    requestId: id,
    ignoreAlreadyStarted: true,
  });
  return id;
}

class JobClient {
  constructor(private readonly client: () => Client, private readonly flow: GradingJobFlow) {}

  async start(assignment: Assignment): Promise<"started" | "busy" | "conflict"> {
    const { work } = assignment;
    const id = gradeFlowId(work.gradingNumber);
    if (work.kind === "regrade") {
      try {
        const reply = await this.client().invokeRPCWithOptions(this.flow.startRegrade, id, assignment, {
          loadAttributeMapInstances: [attemptOutcomes.load(work.attemptId)],
        });
        return reply.status;
      } catch (error) {
        if (error instanceof RpcLockConflictError) return "busy";
        // The job may already have started scoring before an outside termination.
        // Reconcile its state and allow any in-flight scoring request to expire.
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) return "started";
        throw error;
      }
    }

    try {
      await this.client().startFlow(this.flow, id, assignment, {
        requestId: work.attemptId,
        ignoreAlreadyStarted: true,
        attributes: initialGradeAttributes(assignment),
      });
    } catch (error) {
      if (error instanceof FlowAlreadyStartedError) return "conflict";
      throw error;
    }
    return "started";
  }

  async lookup(work: Work) {
    const id = gradeFlowId(work.gradingNumber);
    try {
      const [outcome] = await this.client().getAttributes(id, attemptOutcomes.instance(work.attemptId));
      if (outcome) return { outcome };
      const flow = await this.client().describeFlow(id);
      return { closed: flow.status !== "running" };
    } catch (error) {
      if (error instanceof FlowNotFoundError) return { closed: true };
      throw error;
    }
  }
}

// dex:group group-id:intake group-label:"Open marking session"
// dex:explanation text:"Start grading the first batch using the slots reserved when the session opened."
class OpenSession implements Step<Work[]> {
  readonly inputCodec = batchCodec;

  getStepType() { return "OpenSession"; }

  execute(_context: Context, firstSheets: Work[]): StepDecision {
    if (firstSheets.length === 0) return deadEnd();
    return goToMany(...firstSheets.map(work => StepMovement.of(StartGrading, work)));
  }
}

// dex:group group-id:grading group-label:"Grade admitted sheets"
// dex:explanation text:"Start the independently tracked grading job using the reserved slot."
class StartGrading implements Step<Work> {
  readonly inputCodec = workCodec;

  constructor(private readonly jobs: JobClient) {}

  getStepType() { return "StartGrading"; }

  async execute(context: Context, work: Work): Promise<StepDecision> {
    const status = await this.jobs.start({ work, dispatcherId: context.flowId });
    if (status === "busy") return goTo(WaitToRegrade, work);
    if (status === "conflict") {
      return goTo(FinishGrading, {
        attemptId: work.attemptId,
        outcome: { status: "failed", error: "Grading job identity conflict" },
      });
    }
    return goTo(CheckGrading, work);
  }
}

// dex:group group-id:grading group-label:"Grade admitted sheets"
// dex:explanation text:"Wait for the preceding attempt on this grading number before starting the next regrade."
class WaitToRegrade implements Step<Work> {
  readonly inputCodec = workCodec;

  getStepType() { return "WaitToRegrade"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(2_000));
  }

  execute(_context: Context, work: Work): StepDecision {
    return goTo(StartGrading, work);
  }
}

// dex:group group-id:grading group-label:"Grade admitted sheets"
// dex:explanation text:"Reconcile the durable grading outcome even when the job's notification fails."
class CheckGrading implements Step<Work> {
  readonly inputCodec = workCodec;

  constructor(private readonly jobs: JobClient) {}

  getStepType() { return "CheckGrading"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(15_000));
  }

  async execute(context: Context, work: Work): Promise<StepDecision> {
    if (!activeSheets.get(context).some(item => item.attemptId === work.attemptId)) return deadEnd();
    const result = await this.jobs.lookup(work);
    if (result.outcome) return goTo(FinishGrading, { attemptId: work.attemptId, outcome: result.outcome });
    if (result.closed) return goTo(WaitForStoppedGrading, work);
    return goTo(CheckGrading, work);
  }
}

// dex:group group-id:grading group-label:"Grade admitted sheets"
// dex:explanation text:"Hold the slot through the maximum scoring duration if the grading job closes unexpectedly."
class WaitForStoppedGrading implements Step<Work> {
  readonly inputCodec = workCodec;

  getStepType() { return "WaitForStoppedGrading"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(HOUR_MS + 60_000));
  }

  execute(_context: Context, work: Work): StepDecision {
    return goTo(FinishGrading, {
      attemptId: work.attemptId,
      outcome: { status: "failed", error: "Grading job closed before recording an outcome" },
    });
  }
}

// dex:group group-id:grading group-label:"Grade admitted sheets"
// dex:explanation text:"Account for the result and give the slot to the next sheet or end the drained session."
class FinishGrading implements Step<Notice> {
  readonly inputCodec = noticeCodec;

  getStepType() { return "FinishGrading"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [sessionLock] };
  }

  execute(context: Context, notice: Notice): StepDecision {
    const active = activeSheets.get(context);
    const finished = active.find(work => work.attemptId === notice.attemptId);
    if (!finished) return deadEnd();

    const nextActive = active.filter(work => work.attemptId !== notice.attemptId);
    const [next, ...queued] = waitingSheets.get(context);
    if (next) nextActive.push(next);

    const snapshot = progress.get(context);
    if (notice.outcome.status === "graded") {
      if (notice.outcome.firstSuccess || finished.kind === "initial") snapshot.graded++;
      if (finished.kind === "regrade") snapshot.regraded++;
    } else if (finished.kind === "initial") {
      snapshot.failed++;
    } else {
      snapshot.regradeFailed++;
    }

    snapshot.beingGraded = nextActive.length;
    snapshot.waiting = queued.length;
    const ended = snapshot.kind === "marking" && nextActive.length === 0;
    if (ended) snapshot.status = "ended";
    activeSheets.set(context, nextActive);
    waitingSheets.set(context, queued);
    progress.set(context, snapshot);

    if (ended) return goTo(ArchiveSession, { sessionNumber: finished.sessionNumber, snapshot });
    if (next) return goTo(StartGrading, next);
    return deadEnd();
  }
}

// dex:group group-id:close group-label:"End marking session"
// dex:explanation text:"Preserve the final counts and session identity in the dispatcher that handles later regrades."
class ArchiveSession implements Step<Archive> {
  readonly inputCodec = archiveCodec;

  constructor(private readonly archiveStore: SessionArchiveStore) {}

  getStepType() { return "ArchiveSession"; }

  async execute(_context: Context, archive: Archive): Promise<StepDecision> {
    await this.archiveStore.save(archive);
    return forceComplete(archive.snapshot);
  }
}

export class MarkingSessionFlow implements Flow<Work[]> {
  private readonly openSession = new OpenSession();
  private readonly startGrading: StartGrading;
  private readonly waitToRegrade = new WaitToRegrade();
  private readonly checkGrading: CheckGrading;
  private readonly waitForStoppedGrading = new WaitForStoppedGrading();
  private readonly finishGrading = new FinishGrading();

  private readonly archiveSession: ArchiveSession;

  constructor(client: () => Client, gradingFlow: GradingJobFlow, archiveStore: SessionArchiveStore) {
    this.archiveSession = new ArchiveSession(archiveStore);
    const jobs = new JobClient(client, gradingFlow);
    this.startGrading = new StartGrading(jobs);
    this.checkGrading = new CheckGrading(jobs);
  }

  getFlowType() { return "MarkingSessionFlow"; }

  getSteps(): StepList<Work[]> {
    return StepList.startStep(this.openSession).otherSteps(
      this.startGrading, this.waitToRegrade, this.checkGrading, this.waitForStoppedGrading, this.finishGrading, this.archiveSession,
    );
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [progress, activeSheets, waitingSheets, admissions, finalProgress] };
  }

  @rpc({ inputCodec: workCodec, lockAttributes: [sessionLock] })
  admitSheet(context: Context, work: Work): RPCResult<Admission> {
    const snapshot = progress.get(context);
    if (snapshot.status !== "open" || (snapshot.kind === "regrades" && work.kind === "initial")) {
      return { output: { status: "closed" } };
    }

    const existing = admissions.get(context, work.attemptId);
    const identity = fingerprint(work);
    if (existing) {
      return { output: { status: existing === identity ? "accepted" : "conflict" } };
    }

    if (snapshot.beingGraded === GRADING_SLOTS && snapshot.waiting === WAITING_CAPACITY) {
      return { output: { status: "full" } };
    }

    admissions.set(context, work.attemptId, identity);
    if (snapshot.beingGraded < GRADING_SLOTS) {
      activeSheets.set(context, [...activeSheets.get(context), work]);
      progress.set(context, { ...snapshot, beingGraded: snapshot.beingGraded + 1 });
      return { output: { status: "accepted" }, nextSteps: [StepMovement.of(StartGrading, work)] };
    }

    waitingSheets.set(context, [...waitingSheets.get(context), work]);
    progress.set(context, { ...snapshot, waiting: snapshot.waiting + 1 });
    return { output: { status: "accepted" } };
  }

  @rpc({ inputCodec: noticeCodec, outputCodec: voidCodec })
  reportGrade(context: Context, notice: Notice): RPCResult<void> {
    if (activeSheets.get(context).some(work => work.attemptId === notice.attemptId)) {
      return { output: undefined, nextSteps: [StepMovement.of(FinishGrading, notice)] };
    }
    return { output: undefined };
  }
}
