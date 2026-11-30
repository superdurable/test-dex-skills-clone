import {
  Attribute, Flow, StepList, doubleCodec, forceFail, gracefulComplete, stringCodec,
  type AsyncContext, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { gradingInputCodec, type GradingInput } from "./models.js";

export const gradingStatus = new Attribute("grading-status", stringCodec);
export const gradingScore = new Attribute("grading-score", doubleCodec);
export const gradingSession = new Attribute("grading-session", stringCodec);

const SCORING_CALL_TIMEOUT_MS = 65 * 60_000; // one scoring call answers within an hour

class ScoreSheet implements Step<GradingInput> {
  public readonly inputCodec = gradingInputCodec;

  public constructor(private readonly scoringBaseUrl: () => string) {}

  public getStepType(): string {
    return "ScoreSheet";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 70 * 60_000,
      // The scoring call is silent for up to an hour.
      heartbeatTimeoutMs: 70 * 60_000,
    };
  }

  public async execute(context: AsyncContext, input: GradingInput): Promise<StepDecision> {
    // grading_number is the stable key of this logical effect, so repeated attempts are the same request.
    const response = await fetch(`${this.scoringBaseUrl()}/scoring/scores`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grading_number: input.gradingNumber,
        sheet_id: input.sheetId,
        candidate_number: input.candidateNumber,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(SCORING_CALL_TIMEOUT_MS)]),
    });
    const text = await response.text();
    if (!response.ok) {
      // A confirmed permanent rejection is a decision, not a retry.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        gradingStatus.set(context, "failed");
        return forceFail(`scoring rejected sheet ${input.sheetId}: ${response.status} ${text}`);
      }
      throw new Error(`scoring service ${response.status}: ${text}`);
    }
    const body = JSON.parse(text) as { score?: unknown };
    if (typeof body.score !== "number") {
      throw new Error(`scoring service returned no score: ${text}`);
    }
    gradingScore.set(context, body.score);
    gradingStatus.set(context, "graded");
    return gracefulComplete(body.score);
  }
}

/** One top-level Flow per sheet; its Flow ID is the grading number. */
export class GradingFlow implements Flow<GradingInput> {
  private readonly scoreSheet: ScoreSheet;

  public constructor(scoringBaseUrl: () => string) {
    this.scoreSheet = new ScoreSheet(scoringBaseUrl);
  }

  public getFlowType(): string {
    return "SheetGradingFlow";
  }

  public getSteps(): StepList<GradingInput> {
    return StepList.startStep(this.scoreSheet);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingStatus, gradingScore, gradingSession] };
  }
}
