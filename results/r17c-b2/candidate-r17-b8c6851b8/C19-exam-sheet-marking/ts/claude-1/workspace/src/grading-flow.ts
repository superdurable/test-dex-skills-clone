import {
  Attribute, StepList, forceFail, gracefulComplete, jsonCodec, stringCodec, doubleCodec,
  type AsyncContext, type Flow, type PersistenceSchema, type Step, type StepDecision,
} from "@superdurable/dex";

export interface GradingRequest {
  readonly gradingNumber: string;
  readonly sessionNumber: string;
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export const gradingRequestCodec = jsonCodec<GradingRequest>({
  typeName: "GradingRequest",
  decode: (value) => {
    const v = value as Partial<GradingRequest>;
    if (
      typeof v.gradingNumber !== "string" || typeof v.sessionNumber !== "string" ||
      typeof v.sheetId !== "string" || typeof v.candidateNumber !== "string"
    ) {
      throw new TypeError("invalid GradingRequest");
    }
    return v as GradingRequest;
  },
});

/** State a marking lead (or the controller) can read by grading number. */
export const gradingStatus = new Attribute("grading-status", stringCodec);
export const gradingScore = new Attribute("grading-score", doubleCodec);
export const gradingRequestAttr = new Attribute("grading-request", gradingRequestCodec);

const MINUTE = 60_000;
/** One scoring call answers within an hour; allow a margin. */
const SCORING_CALL_TIMEOUT_MS = 70 * MINUTE;
const HEARTBEAT_EVERY_MS = 15_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

class PermanentScoringError extends Error {}

async function callScoring(baseUrl: string, request: GradingRequest, signal: AbortSignal): Promise<number> {
  const response = await fetch(`${baseUrl}/scoring/scores`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grading_number: request.gradingNumber,
      sheet_id: request.sheetId,
      candidate_number: request.candidateNumber,
    }),
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const message = `scoring service answered ${response.status}: ${text}`;
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      throw new PermanentScoringError(message);
    }
    throw new Error(message);
  }
  const body = (await response.json()) as { score?: unknown };
  if (typeof body.score !== "number") {
    throw new Error("scoring service answered without a numeric score");
  }
  return body.score;
}

class ScoreSheet implements Step<GradingRequest> {
  public readonly inputCodec = gradingRequestCodec;

  public constructor(private readonly scoringBaseUrl: string) {}

  public getStepType(): string {
    return "ScoreSheet";
  }

  public getStepOptions() {
    return {
      executeMethodTimeoutMs: SCORING_CALL_TIMEOUT_MS + 5 * MINUTE,
      heartbeatTimeoutMs: 2 * MINUTE,
    };
  }

  // Scoring is a read-like call keyed by the grading number, so repeating it is safe.
  public async execute(context: AsyncContext, request: GradingRequest): Promise<StepDecision> {
    gradingRequestAttr.set(context, request);
    gradingStatus.set(context, "scoring");
    const abort = new AbortController();
    const onCancel = () => abort.abort();
    context.cancellationSignal.addEventListener("abort", onCancel, { once: true });
    const timeout = setTimeout(() => abort.abort(), SCORING_CALL_TIMEOUT_MS);
    try {
      const call = callScoring(this.scoringBaseUrl, request, abort.signal).then(
        (score) => ({ score }),
        (error: unknown) => ({ error }),
      );
      let outcome: { score: number } | { error: unknown } | undefined;
      while (outcome === undefined) {
        outcome = await Promise.race([call, sleep(HEARTBEAT_EVERY_MS, abort.signal).then(() => undefined)]);
        if (outcome === undefined && !abort.signal.aborted) {
          await context.recordHeartbeat(undefined);
        } else if (outcome === undefined) {
          outcome = await call;
        }
      }
      if ("error" in outcome) {
        if (outcome.error instanceof PermanentScoringError) {
          gradingStatus.set(context, "failed");
          return forceFail(outcome.error.message);
        }
        throw outcome.error;
      }
      gradingScore.set(context, outcome.score);
      gradingStatus.set(context, "graded");
      return gracefulComplete({ sheetId: request.sheetId, score: outcome.score });
    } finally {
      clearTimeout(timeout);
      context.cancellationSignal.removeEventListener("abort", onCancel);
    }
  }
}

/** One top-level Flow per sheet; its Flow ID is the grading number. */
export class GradingFlow implements Flow<GradingRequest> {
  private readonly scoreSheet: ScoreSheet;

  public constructor(scoringBaseUrl: string) {
    this.scoreSheet = new ScoreSheet(scoringBaseUrl);
  }

  public getFlowType(): string {
    return "GradingFlow";
  }

  public getSteps(): StepList<GradingRequest> {
    return StepList.startStep(this.scoreSheet);
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [gradingStatus, gradingScore, gradingRequestAttr] };
  }
}
