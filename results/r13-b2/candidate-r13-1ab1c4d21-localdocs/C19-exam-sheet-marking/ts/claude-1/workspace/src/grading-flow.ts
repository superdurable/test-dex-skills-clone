import {
  StepList, forceFail, gracefulComplete, jsonCodec,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision, type StepOptions,
} from "@superdurable/dex";
import { gradingScore, type GradeRequest } from "./model.js";

const HOUR_MS = 60 * 60_000;
export const gradeRequestCodec = jsonCodec<GradeRequest>();
export const gradeResultCodec = jsonCodec<{ sheetId: string; score: number }>();

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Calls the scoring service for one sheet and records its score."
class ScoreSheet implements Step<GradeRequest> {
  public readonly inputCodec = gradeRequestCodec;

  public constructor(private readonly scoringBaseUrl: string) {}

  public getStepType(): string {
    return "ScoreSheet";
  }

  public getStepOptions(): StepOptions {
    // One scoring call answers within an hour; allow it and keep the heartbeat quiet that long.
    return {
      executeMethodTimeoutMs: HOUR_MS + 10 * 60_000,
      heartbeatTimeoutMs: HOUR_MS + 10 * 60_000,
      executeRetry: { totalDurationMs: 6 * HOUR_MS },
    };
  }

  public async execute(context: AsyncContext, request: GradeRequest): Promise<StepDecision> {
    // The grading number (the Flow ID) keys the call, so a repeated attempt scores the same sheet.
    const response = await fetch(`${this.scoringBaseUrl}/scoring/scores`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grading_number: context.flowId,
        sheet_id: request.sheetId,
        candidate_number: request.candidateNumber,
      }),
      signal: AbortSignal.any([context.cancellationSignal, AbortSignal.timeout(HOUR_MS + 5 * 60_000)]),
    });
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      return forceFail(`scoring rejected the sheet: HTTP ${response.status} ${await response.text()}`);
    }
    if (!response.ok) {
      throw new Error(`scoring service answered HTTP ${response.status}`);
    }
    const body = (await response.json()) as { score?: unknown };
    if (typeof body.score !== "number") {
      throw new Error("scoring service answered without a score");
    }
    gradingScore.set(context, { score: body.score });
    return gracefulComplete({ sheetId: request.sheetId, score: body.score });
  }
}

/** One sheet's grading job; its Flow ID is the grading number. */
export class SheetGradingFlow implements Flow<GradeRequest> {
  private readonly scoreSheet: ScoreSheet;

  public constructor(scoringBaseUrl: string) {
    this.scoreSheet = new ScoreSheet(scoringBaseUrl);
  }

  public getFlowType(): string {
    return "SheetGradingFlow";
  }

  public getSteps(): StepList<GradeRequest> {
    return StepList.startStep(this.scoreSheet);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingScore] };
  }
}
