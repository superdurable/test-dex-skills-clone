import {
  Attribute, ExecuteFailure, type Context, type Flow, forceComplete, jsonCodec,
  type PersistenceSchema, type Step, type StepDecision, StepList, type StepOptions, Timer, Wait,
} from "@superdurable/dex";
import { SCORING_TIMEOUT_MS, type Grade, type GradingJob } from "./model.js";
import type { ScoringService } from "./scoring.js";

export const gradingJob = new Attribute("grading-job", jsonCodec<GradingJob>());
export const gradingResult = new Attribute("grading-result", jsonCodec<Grade>());
export const hasBeenGraded = new Attribute("has-been-graded", jsonCodec<{ value: boolean }>());

function recordGrade(context: Context, job: GradingJob, grade: Grade): void {
  gradingResult.set(context, grade);
  hasBeenGraded.set(context, { value: grade.status === "graded" || job.previously_graded === true });
}

// dex:group group-id:scoring group-label:"Scoring"
// dex:explanation text:"Wait for an interrupted scoring call to settle and record the failed attempt."
class SettleInterruptedScore implements Step<GradingJob> {
  getStepType(): string { return "SettleInterruptedScore"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(SCORING_TIMEOUT_MS));
  }

  execute(context: Context, job: GradingJob): StepDecision {
    const grade: Grade = { status: "failed", error: "Scoring call was interrupted or its result was lost" };
    recordGrade(context, job, grade);
    return forceComplete(grade);
  }
}

// dex:group group-id:scoring group-label:"Scoring"
// dex:explanation text:"Send the answer sheet to the scoring service and record the outcome."
class ScoreSheet implements Step<GradingJob> {
  constructor(private readonly scoring: ScoringService) {}

  getStepType(): string { return "ScoreSheet"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SCORING_TIMEOUT_MS + 10_000,
      heartbeatTimeoutMs: SCORING_TIMEOUT_MS + 10_000,
      executeRetry: { maximumAttempts: 1 },
      executeFailure: ExecuteFailure.proceedTo(SettleInterruptedScore),
    };
  }

  async execute(context: Context, job: GradingJob): Promise<StepDecision> {
    const grade = await this.scoring.score(job, context.cancellationSignal);
    recordGrade(context, job, grade);
    return forceComplete(grade);
  }
}

export class GradingJobFlow implements Flow<GradingJob> {
  private readonly scoreSheet: ScoreSheet;
  private readonly settleInterruptedScore = new SettleInterruptedScore();

  constructor(scoring: ScoringService) {
    this.scoreSheet = new ScoreSheet(scoring);
  }

  getFlowType(): string { return "GradingJobFlow"; }

  getSteps(): StepList<GradingJob> {
    return StepList.startStep(this.scoreSheet).otherSteps(this.settleInterruptedScore);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingJob, gradingResult, hasBeenGraded] };
  }
}
