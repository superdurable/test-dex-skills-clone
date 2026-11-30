import {
  Attribute, AttributeMap, ExecuteFailure, InitialAttribute, StepList, StepMovement, Timer, Wait,
  deadEnd, goTo, jsonCodec, rpc,
  type Context, type Flow, type PersistenceSchema, type RPCResult, type Step, type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import { HOUR_MS, type Assignment, type Notice, type Outcome, type Work } from "./model.js";
import type { ScoringService } from "./scoring.js";

type GradingState = {
  assignment: Assignment;
  attempts: number;
  lastScore?: number;
  outcome?: Outcome;
};

export const jobState = new Attribute("grading-state", jsonCodec<GradingState>());
export const attemptOutcomes = new AttributeMap("grading-outcomes", jsonCodec<Outcome>());
const assignmentCodec = jsonCodec<Assignment>();
const deliveryCodec = jsonCodec<{ dispatcherId: string; notice: Notice }>();
interface DispatcherNotifier {
  notify(dispatcherId: string, notice: Notice): Promise<void>;
}

export function initialGradeAttributes(assignment: Assignment) {
  return [InitialAttribute.of(jobState, { assignment, attempts: 1 })];
}

function matchesJob(original: Work, requested: Work): boolean {
  return original.gradingNumber === requested.gradingNumber &&
    original.sessionNumber === requested.sessionNumber &&
    original.sheetId === requested.sheetId &&
    original.candidateNumber === requested.candidateNumber;
}

function recordOutcome(context: Context, assignment: Assignment, outcome: Outcome) {
  const previous = jobState.get(context);
  const result = outcome.status === "graded"
    ? { ...outcome, firstSuccess: previous.lastScore === undefined }
    : outcome;
  attemptOutcomes.set(context, assignment.work.attemptId, result);
  jobState.set(context, {
    ...previous,
    outcome: result,
    lastScore: outcome.status === "graded" ? outcome.score : previous.lastScore,
  });
  return {
    dispatcherId: assignment.dispatcherId,
    notice: { attemptId: assignment.work.attemptId, outcome: result },
  };
}

// dex:group group-id:score group-label:"Score sheet"
// dex:explanation text:"Call the scoring service for the admitted grading attempt and store its result."
class ScoreSheet implements Step<Assignment> {
  readonly inputCodec = assignmentCodec;

  constructor(private readonly scoring: ScoringService) {}

  getStepType() { return "ScoreSheet"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: HOUR_MS + 60_000,
      heartbeatTimeoutMs: HOUR_MS + 60_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(WaitForUncertainScore),
    };
  }

  async execute(context: Context, assignment: Assignment): Promise<StepDecision> {
    context.cancellationSignal.throwIfAborted();
    const outcome = await this.scoring.score(assignment.work, context.cancellationSignal);
    const delivery = recordOutcome(context, assignment, outcome);
    return goTo(NotifyDispatcher, delivery);
  }
}

// dex:group group-id:score group-label:"Score sheet"
// dex:explanation text:"Keep the grading slot reserved until a possibly unanswered scoring request has expired."
class WaitForUncertainScore implements Step<Assignment> {
  readonly inputCodec = assignmentCodec;

  getStepType() { return "WaitForUncertainScore"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(HOUR_MS + 60_000));
  }

  execute(context: Context, assignment: Assignment): StepDecision {
    const delivery = recordOutcome(context, assignment, {
      status: "failed",
      error: "The scoring attempt ended without a confirmed result",
    });
    return goTo(NotifyDispatcher, delivery);
  }
}

// dex:group group-id:notify group-label:"Report result"
// dex:explanation text:"Wake the session dispatcher after the grading result is durably recorded."
class NotifyDispatcher implements Step<{ dispatcherId: string; notice: Notice }> {
  readonly inputCodec = deliveryCodec;

  constructor(private readonly dispatcher: DispatcherNotifier) {}

  getStepType() { return "NotifyDispatcher"; }

  getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 3 } };
  }

  async execute(_context: Context, delivery: { dispatcherId: string; notice: Notice }): Promise<StepDecision> {
    await this.dispatcher.notify(delivery.dispatcherId, delivery.notice);
    return deadEnd();
  }
}

export class GradingJobFlow implements Flow<Assignment> {
  private readonly scoreSheet: ScoreSheet;
  private readonly waitForUncertainScore = new WaitForUncertainScore();
  private readonly notifyDispatcher: NotifyDispatcher;

  constructor(scoring: ScoringService, dispatcher: DispatcherNotifier) {
    this.scoreSheet = new ScoreSheet(scoring);
    this.notifyDispatcher = new NotifyDispatcher(dispatcher);
  }

  getFlowType() { return "GradingJobFlow"; }

  getSteps(): StepList<Assignment> {
    return StepList.startStep(this.scoreSheet).otherSteps(this.waitForUncertainScore, this.notifyDispatcher);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [jobState, attemptOutcomes] };
  }

  @rpc({ inputCodec: assignmentCodec, lockAttributes: [jobState.lock()] })
  startRegrade(context: Context, assignment: Assignment): RPCResult<{ status: "started" | "busy" | "conflict" }> {
    const current = jobState.get(context);
    if (!matchesJob(current.assignment.work, assignment.work)) {
      return { output: { status: "conflict" } };
    }

    const attemptId = assignment.work.attemptId;
    if (current.assignment.work.attemptId === attemptId || attemptOutcomes.get(context, attemptId)) {
      return { output: { status: "started" } };
    }
    if (!current.outcome) {
      return { output: { status: "busy" } };
    }

    jobState.set(context, { assignment, attempts: current.attempts + 1, lastScore: current.lastScore });
    return {
      output: { status: "started" },
      nextSteps: [StepMovement.of(ScoreSheet, assignment)],
    };
  }
}
