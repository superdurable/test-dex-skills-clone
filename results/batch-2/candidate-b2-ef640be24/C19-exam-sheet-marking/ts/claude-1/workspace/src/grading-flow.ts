import {
  Attribute,
  ExecuteFailure,
  StepList,
  gracefulComplete,
  jsonCodec,
  type AsyncContext,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";
import type { ScoreSheet, ScoringService } from "./scoring-service.js";

export interface Sheet {
  readonly sheetId: string;
  readonly scanRef: string;
}

export interface GradingResult {
  readonly gradingNumber: string;
  readonly status: "graded" | "failed";
  readonly score?: number;
  readonly maxScore?: number;
}

export function parseSheet(value: unknown): Sheet {
  const candidate = value as Partial<Sheet>;
  if (typeof candidate?.sheetId !== "string" || typeof candidate.scanRef !== "string") {
    throw new TypeError("invalid Sheet");
  }
  return { sheetId: candidate.sheetId, scanRef: candidate.scanRef };
}

export const sheetCodec = jsonCodec<Sheet>({ typeName: "Sheet", decode: parseSheet });

export const gradingResultCodec = jsonCodec<GradingResult>({
  typeName: "GradingResult",
  decode: (value) => {
    const candidate = value as Partial<GradingResult>;
    if (typeof candidate.gradingNumber !== "string" || (candidate.status !== "graded" && candidate.status !== "failed")) {
      throw new TypeError("invalid GradingResult");
    }
    return candidate as GradingResult;
  },
});

/** Grading number of a sheet: the Flow ID markers use to look it up. */
export function gradingNumberOf(sessionFlowId: string, sheetId: string): string {
  return `grading-${sessionFlowId}-${sheetId}`;
}

/** Latest outcome, readable by markers with a Client Attribute read. */
export const gradingOutcome = new Attribute("grading-outcome", gradingResultCodec);

// dex:group group-id:grade group-label:"Grade"
// dex:explanation text:"Calls the scoring service for the sheet and records the score."
class ScoreSheetStep implements Step<Sheet> {
  public readonly inputCodec = sheetCodec;

  public constructor(private readonly scoring: ScoringService) {}

  public getStepType(): string {
    return "ScoreSheetStep";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 90 * 60_000, // scoring takes one minute to one hour
      executeRetry: { maximumAttempts: 5 },
      executeFailure: ExecuteFailure.proceedTo(RecordGradingFailure),
    };
  }

  public async execute(context: AsyncContext, sheet: Sheet): Promise<StepDecision> {
    const result = await this.scoring.scoreSheet(
      { gradingNumber: context.flowId, sheetId: sheet.sheetId, scanRef: sheet.scanRef },
      context.cancellationSignal,
    );
    const outcome: GradingResult = {
      gradingNumber: context.flowId,
      status: "graded",
      score: result.score,
      maxScore: result.maxScore,
    };
    gradingOutcome.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:grade group-label:"Grade"
// dex:explanation text:"Records that the sheet could not be scored after all retries."
class RecordGradingFailure implements Step<Sheet> {
  public readonly inputCodec = sheetCodec;

  public getStepType(): string {
    return "RecordGradingFailure";
  }

  public execute(context: Context, _sheet: Sheet): StepDecision {
    const outcome: GradingResult = { gradingNumber: context.flowId, status: "failed" };
    gradingOutcome.set(context, outcome);
    return gracefulComplete(outcome);
  }
}

/** One Flow per sheet. Its Flow ID is the grading number. */
export class SheetGradingFlow implements Flow<Sheet> {
  private readonly scoreSheetStep: ScoreSheetStep;
  private readonly recordGradingFailure = new RecordGradingFailure();

  public constructor(scoreSheet: ScoreSheet) {
    this.scoreSheetStep = new ScoreSheetStep({ scoreSheet });
  }

  public getFlowType(): string {
    return "SheetGradingFlow";
  }

  public getSteps(): StepList<Sheet> {
    return StepList.startStep(this.scoreSheetStep).otherSteps(this.recordGradingFailure);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingOutcome] };
  }
}
