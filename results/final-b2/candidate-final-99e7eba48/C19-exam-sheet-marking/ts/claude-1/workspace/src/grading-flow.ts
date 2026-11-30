import {
  Attribute, ExecuteFailure, gracefulComplete, goTo, StepList,
  type AsyncContext, type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import {
  gradingOutcomeCodec, gradingRecordCodec, gradingRequestCodec,
  type GradingOutcome, type GradingRecord, type GradingRequest, type ScoringService, type SessionReporter,
} from "./types.js";

const SCORING_CALL_TIMEOUT_MS = 60 * 60_000; // grading takes one minute to one hour
const MAX_ATTEMPTS = 3;

export const gradingRecord = new Attribute("grading-record", gradingRecordCodec);

// dex:group group-id:grade group-label:"Grade"
// dex:explanation text:"Call the scoring service for the sheet and record the score."
class ScoreSheet implements Step<GradingRequest> {
  public readonly inputCodec = gradingRequestCodec;
  public constructor(private readonly scoring: ScoringService) {}
  public getStepType(): string {
    return "ScoreSheet";
  }
  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: SCORING_CALL_TIMEOUT_MS + 60_000,
      heartbeatTimeoutMs: SCORING_CALL_TIMEOUT_MS + 60_000,
      executeRetry: { maximumAttempts: MAX_ATTEMPTS, totalDurationMs: MAX_ATTEMPTS * (SCORING_CALL_TIMEOUT_MS + 60_000) + 10 * 60_000 },
      executeFailure: ExecuteFailure.proceedTo(MarkGradingFailed),
    };
  }
  public async execute(context: AsyncContext, request: GradingRequest): Promise<StepDecision> {
    const signal = AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(SCORING_CALL_TIMEOUT_MS)]);
    const { score } = await this.scoring.scoreSheet(request.sheetId, signal);
    gradingRecord.set(context, record(request, "graded", score));
    return goTo(ReportGrading, { ...request, failed: false, score });
  }
}

// dex:group group-id:grade group-label:"Grade"
// dex:explanation text:"Record that scoring failed for good so the session can move on."
class MarkGradingFailed implements Step<GradingRequest> {
  public readonly inputCodec = gradingRequestCodec;
  public getStepType(): string {
    return "MarkGradingFailed";
  }
  public execute(context: Context, request: GradingRequest): StepDecision {
    gradingRecord.set(context, record(request, "failed"));
    return goTo(ReportGrading, { ...request, failed: true });
  }
}

// dex:group group-id:grade group-label:"Grade"
// dex:explanation text:"Tell the owning session that this grading is finished."
class ReportGrading implements Step<GradingOutcome> {
  public readonly inputCodec = gradingOutcomeCodec;
  public constructor(private readonly reporter: SessionReporter) {}
  public getStepType(): string {
    return "ReportGrading";
  }
  public getStepOptions(): StepOptions {
    return { executeRetry: { maximumAttempts: 5, totalDurationMs: 10 * 60_000 } };
  }
  public async execute(_context: Context, outcome: GradingOutcome): Promise<StepDecision> {
    if (outcome.reportToSession) {
      await this.reporter.reportGrading(outcome.sessionFlowId, { gradingNumber: outcome.gradingNumber, failed: outcome.failed });
    }
    return gracefulComplete(outcome.failed ? "failed" : "graded");
  }
}

export function newGradingRecord(request: GradingRequest, status: GradingRecord["status"], score?: number): GradingRecord {
  return record(request, status, score);
}

function record(request: GradingRequest, status: GradingRecord["status"], score?: number): GradingRecord {
  return {
    gradingNumber: request.gradingNumber,
    sessionFlowId: request.sessionFlowId,
    sheetId: request.sheetId,
    status,
    score,
    isRegrade: !request.reportToSession,
  };
}

/** One grading of one sheet. Its Flow ID is the grading number markers look up and regrade by. */
export class GradingFlow implements Flow<GradingRequest> {
  private readonly scoreSheet: ScoreSheet;
  private readonly markGradingFailed = new MarkGradingFailed();
  private readonly reportGrading: ReportGrading;

  public constructor(scoring: ScoringService, reporter: SessionReporter) {
    this.scoreSheet = new ScoreSheet(scoring);
    this.reportGrading = new ReportGrading(reporter);
  }
  public getFlowType(): string {
    return "GradingFlow";
  }
  public getSteps(): StepList<GradingRequest> {
    return StepList.startStep(this.scoreSheet).otherSteps(this.markGradingFailed, this.reportGrading);
  }
  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingRecord] };
  }
}
