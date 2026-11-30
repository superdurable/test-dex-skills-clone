import {
  Attribute, StepList, gracefulComplete, jsonCodec,
  type Context, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { ONE_HOUR_MS, gradingRequestCodec, type GradingRequest } from "./model.js";
import { type ScoringResult, type ScoringService } from "./scoring-service.js";

export const gradingRequest = new Attribute("grading-request", gradingRequestCodec);
export const gradingResult = new Attribute("grading-result", jsonCodec<ScoringResult>({ typeName: "ScoringResult" }));

// dex:group group-id:score group-label:"Score answer sheet"
// dex:explanation text:"Submit the sheet to the scoring service and record the result."
class ScoreSheet implements Step<GradingRequest> {
  readonly inputCodec = gradingRequestCodec;

  constructor(private readonly scoring: ScoringService) {}

  getStepType(): string { return "ScoreSheet"; }

  getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: ONE_HOUR_MS + 2 * 60_000,
      heartbeatTimeoutMs: ONE_HOUR_MS + 2 * 60_000,
      executeRetry: { maximumAttempts: 1 },
      executeDurability: "sync",
    };
  }

  async execute(context: Context, job: GradingRequest): Promise<StepDecision> {
    const result = await this.scoring.score(job, context.cancellationSignal);
    gradingResult.set(context, result);
    return gracefulComplete();
  }
}

export class GradingJob implements Flow<GradingRequest> {
  private readonly scoreSheet: ScoreSheet;

  constructor(scoring: ScoringService) {
    this.scoreSheet = new ScoreSheet(scoring);
  }

  getFlowType(): string { return "GradingJob"; }

  getSteps(): StepList<GradingRequest> {
    return StepList.startStep(this.scoreSheet);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingRequest, gradingResult] };
  }
}
