import {
  Attribute, ExecuteFailure, StepList, StepMovement, Timer, Wait, deadEnd, goTo, jsonCodec, rpc,
} from "@superdurable/dex";
import type {
  Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision, StepOptions,
} from "@superdurable/dex";
import { fetch } from "undici";
import type { Dispatcher } from "undici";
import { HOUR_MS } from "./model.js";
import type { GradeState, GradingIdentity, ScoringOutcome } from "./model.js";

export const gradeState = new Attribute("grade", jsonCodec<GradeState>())
  .writesRequireLock();

type GradeAttempt = GradingIdentity & { revision: number };
type GradeResult = { revision: number; outcome: ScoringOutcome };
type RegradeRequest = { expectedRevision: number };
type RegradeReply = { revision: number } | { conflict: true };

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Call the scoring service for the current grading revision."
class ScoreSheet implements Step<GradeAttempt> {
  constructor(
    private readonly scoringUrl: URL,
    private readonly scoringTransport: Dispatcher,
  ) {}

  getStepType(): string { return "ScoreSheet"; }

  getStepOptions(): StepOptions {
    // A lost connection can leave the previous request scoring for up to an hour.
    const retryDelayMs = HOUR_MS + 60_000;
    return {
      executeMethodTimeoutMs: HOUR_MS + 5 * 60_000,
      heartbeatTimeoutMs: HOUR_MS + 5 * 60_000,
      executeRetry: {
        maximumAttempts: 3,
        initialIntervalMs: retryDelayMs,
        maximumIntervalMs: retryDelayMs,
        totalDurationMs: 6 * HOUR_MS,
      },
      executeFailure: ExecuteFailure.proceedTo(ScoringUnconfirmed),
    };
  }

  async execute(context: Context, input: GradeAttempt): Promise<StepDecision> {
    const signal = AbortSignal.any([
      context.cancellationSignal,
      AbortSignal.timeout(HOUR_MS + 60_000),
    ]);
    const response = await fetch(this.scoringUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `${input.gradingNumber}/${input.revision}`,
      },
      body: JSON.stringify({ grading_number: input.gradingNumber, ...input.sheet }),
      signal,
      dispatcher: this.scoringTransport,
      redirect: "error",
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        throw new Error(`Scoring service returned HTTP ${response.status}`);
      }
      return goTo(SaveGrade, {
        revision: input.revision,
        outcome: { status: "failed", error: `Scoring service returned HTTP ${response.status}` },
      });
    }

    const result = await response.json() as { sheet_id?: unknown; score?: unknown } | null;
    if (result?.sheet_id !== input.sheet.sheet_id ||
        typeof result.score !== "number" || !Number.isFinite(result.score)) {
      throw new Error("Invalid scoring response");
    }
    return goTo(SaveGrade, {
      revision: input.revision,
      outcome: { status: "graded", score: result.score },
    });
  }
}

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Give the final unconfirmed scoring call time to finish before releasing its slot."
class ScoringUnconfirmed implements Step<GradeAttempt> {
  getStepType(): string { return "ScoringUnconfirmed"; }

  waitFor(): Wait {
    return Wait.until(Timer.byDuration(HOUR_MS + 60_000));
  }

  execute(_context: Context, input: GradeAttempt): StepDecision {
    return goTo(SaveGrade, {
      revision: input.revision,
      outcome: { status: "failed", error: "Scoring could not be confirmed" },
    });
  }
}

// dex:group group-id:grading group-label:"Grading"
// dex:explanation text:"Save the outcome where markers and the session can read it."
class SaveGrade implements Step<GradeResult> {
  getStepType(): string { return "SaveGrade"; }

  getStepOptions(): StepOptions {
    return { executeLockAttributes: [gradeState.lock()] };
  }

  execute(context: Context, input: GradeResult): StepDecision {
    const current = gradeState.get(context);
    if (current.status === "grading" && current.revision === input.revision) {
      gradeState.set(context, { ...current, ...input.outcome });
    }
    return deadEnd();
  }
}

export class SheetGradingFlow implements Flow<GradeAttempt> {
  private readonly scoreSheet: ScoreSheet;
  private readonly saveGrade = new SaveGrade();
  private readonly scoringUnconfirmed = new ScoringUnconfirmed();

  constructor(scoringUrl: URL, scoringTransport: Dispatcher) {
    this.scoreSheet = new ScoreSheet(scoringUrl, scoringTransport);
  }

  getFlowType(): string { return "SheetGrading"; }

  getSteps(): StepList<GradeAttempt> {
    return StepList.startStep(this.scoreSheet).otherSteps(this.saveGrade, this.scoringUnconfirmed);
  }

  getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradeState] };
  }

  @rpc({ lockAttributes: [gradeState.lock()] })
  requestRegrade(context: Context, input: RegradeRequest): RPCResult<RegradeReply> {
    const current = gradeState.get(context);
    const revision = input.expectedRevision + 1;
    if (current.revision === revision) {
      return { output: { revision } };
    }
    if (current.revision !== input.expectedRevision || current.status === "grading") {
      return { output: { conflict: true } };
    }
    const attempt = {
      gradingNumber: current.gradingNumber,
      sessionNumber: current.sessionNumber,
      sheet: current.sheet,
      revision,
    };
    gradeState.set(context, { ...attempt, status: "grading" });
    return { output: { revision }, nextSteps: [StepMovement.of(ScoreSheet, attempt)] };
  }
}
