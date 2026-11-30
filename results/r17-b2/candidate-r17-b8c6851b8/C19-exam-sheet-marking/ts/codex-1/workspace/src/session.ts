import {
  Attribute, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  InitialAttribute, StepList, StepMovement, Timer, Wait, deadEnd, forceComplete,
  goTo, goToMany, jsonCodec, rpc,
} from "@superdurable/dex";
import type {
  Client, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { gradeState, SheetGradingFlow } from "./grading.js";
import { gradingId, MAX_GRADING, MAX_WAITING } from "./model.js";
import type { Work } from "./model.js";

interface Session {
  sessionNumber: string;
  status: "open" | "ended";
  graded: number;
  failed: number;
  waiting: number;
  active: string[];
}

export type Admission = "accepted" | "full" | "ended";
export const sessionState = new Attribute("session", jsonCodec<Session>()).writesRequireLock();
const waitingList = new Attribute("waiting-list", jsonCodec<Work[]>())
  .writesRequireAttributeLock(sessionState);

export interface DexConnection { getClient(): Client }

type StartedGrading = { gradingNumber: string; revision: number; runId: string };
type FinishedGrading = { gradingNumber: string; status: "graded" | "failed" };

export function newSession(sessionNumber: string, batch: Work[]) {
  const active = batch.slice(0, MAX_GRADING);
  const waiting = batch.slice(MAX_GRADING);
  const state: Session = {
    sessionNumber,
    status: "open",
    graded: 0,
    failed: 0,
    waiting: waiting.length,
    active: active.map(({ gradingNumber }) => gradingNumber),
  };
  return {
    active,
    attributes: [InitialAttribute.of(sessionState, state), InitialAttribute.of(waitingList, waiting)],
  };
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Launch the slots reserved for the first arrival."
class LaunchFirstBatch implements Step<Work[]> {
  getStepType(): string { return "LaunchFirstBatch"; }

  execute(_context: Context, work: Work[]): StepDecision {
    return goToMany(...work.map((item) => StepMovement.of(LaunchGrading, item)));
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Start a separately tracked grading job or request its next revision."
class LaunchGrading implements Step<Work> {
  constructor(
    private readonly connection: DexConnection,
    private readonly grading: SheetGradingFlow,
  ) {}

  getStepType(): string { return "LaunchGrading"; }

  async execute(_context: Context, work: Work): Promise<StepDecision> {
    const client = this.connection.getClient();
    const flowId = gradingId(work.gradingNumber);
    if (work.kind === "firstGrade") {
      const input = {
        gradingNumber: work.gradingNumber,
        sessionNumber: work.sessionNumber,
        sheet: work.sheet,
        revision: 1,
      };
      const runId = await client.startFlow(this.grading, flowId, input, {
        attributes: [InitialAttribute.of(gradeState, { ...input, status: "grading" })],
        requestId: "first-grade",
        ignoreAlreadyStarted: true,
      });
      return goTo(ObserveGrading, { gradingNumber: work.gradingNumber, revision: 1, runId });
    }

    try {
      const { runId } = await client.describeFlow(flowId);
      const result = await client.invokeRPCWithOptions(
        this.grading.requestRegrade, flowId, { expectedRevision: work.expectedRevision },
        { requestId: `regrade-${work.expectedRevision}` }, runId,
      );
      if ("revision" in result) {
        return goTo(ObserveGrading, { gradingNumber: work.gradingNumber, revision: result.revision, runId });
      }
    } catch (error) {
      if (!(error instanceof FlowNotFoundError ||
            error instanceof FlowNotActiveOrNotFoundError ||
            error instanceof FlowClosingError)) {
        throw error;
      }
    }
    return goTo(RecordGrading, { gradingNumber: work.gradingNumber, status: "failed" });
  }
}

// dex:group group-id:dispatch group-label:"Dispatch"
// dex:explanation text:"Check the grading revision without occupying a worker while it scores."
class ObserveGrading implements Step<StartedGrading> {
  constructor(private readonly connection: DexConnection) {}

  getStepType(): string { return "ObserveGrading"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(2_000));
  }

  async execute(_context: Context, started: StartedGrading): Promise<StepDecision> {
    const client = this.connection.getClient();
    const flowId = gradingId(started.gradingNumber);
    try {
      const [grade] = await client.getFlowRunAttributes(flowId, started.runId, gradeState);
      if (grade && grade.revision === started.revision && grade.status !== "grading") {
        return goTo(RecordGrading, { gradingNumber: started.gradingNumber, status: grade.status });
      }
      const { status } = await client.describeFlow(flowId, started.runId);
      if (status === "running") {
        return goTo(ObserveGrading, started);
      }
    } catch (error) {
      if (!(error instanceof FlowNotFoundError)) {
        throw error;
      }
    }
    return goTo(RecordGrading, { gradingNumber: started.gradingNumber, status: "failed" });
  }
}

// dex:group group-id:session group-label:"Session"
// dex:explanation text:"Count the result, refill the slot from the queue, or close an empty session."
class RecordGrading implements Step<FinishedGrading> {
  getStepType(): string { return "RecordGrading"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [sessionState.lock()] };
  }

  execute(context: Context, finished: FinishedGrading): StepDecision {
    const state = sessionState.get(context);
    const active = state.active.filter((number) => number !== finished.gradingNumber);
    const updated = { ...state, active, [finished.status]: state[finished.status] + 1 };
    const [next, ...rest] = waitingList.get(context);

    if (next) {
      active.push(next.gradingNumber);
      sessionState.set(context, { ...updated, waiting: rest.length });
      waitingList.set(context, rest);
      return goTo(LaunchGrading, next);
    }
    if (active.length === 0) {
      sessionState.set(context, { ...updated, status: "ended" });
      return forceComplete();
    }
    sessionState.set(context, updated);
    return deadEnd();
  }
}

export class MarkingSessionFlow implements Flow<Work[]> {
  private readonly launchFirstBatch = new LaunchFirstBatch();
  private readonly recordGrading = new RecordGrading();
  private readonly launchGrading: LaunchGrading;
  private readonly observeGrading: ObserveGrading;

  constructor(connection: DexConnection, grading: SheetGradingFlow) {
    this.launchGrading = new LaunchGrading(connection, grading);
    this.observeGrading = new ObserveGrading(connection);
  }

  getFlowType(): string { return "MarkingSession"; }

  getSteps(): StepList<Work[]> {
    return StepList.startStep(this.launchFirstBatch)
      .otherSteps(this.launchGrading, this.observeGrading, this.recordGrading);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [sessionState, waitingList] };
  }

  @rpc({ lockAttributes: [sessionState.lock()] })
  admit(context: Context, work: Work): RPCResult<{ status: Admission }> {
    const state = sessionState.get(context);
    if (state.status === "ended") {
      return { output: { status: "ended" } };
    }

    const queue = waitingList.get(context);
    if (state.active.includes(work.gradingNumber) ||
        queue.some((item) => item.gradingNumber === work.gradingNumber)) {
      return { output: { status: "accepted" } };
    }
    if (state.active.length < MAX_GRADING) {
      sessionState.set(context, { ...state, active: [...state.active, work.gradingNumber] });
      return {
        output: { status: "accepted" },
        nextSteps: [StepMovement.of(LaunchGrading, work)],
      };
    }
    if (queue.length >= MAX_WAITING) {
      return { output: { status: "full" } };
    }
    waitingList.set(context, [...queue, work]);
    sessionState.set(context, { ...state, waiting: queue.length + 1 });
    return { output: { status: "accepted" } };
  }
}
