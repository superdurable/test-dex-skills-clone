// Stand-in for the external scoring service. The real one is licensed for at most
// 10 sheets of a session graded at the same time; the session Flow enforces that.
export interface ScoreRequest {
  readonly gradingNumber: string;
  readonly sheetId: string;
  readonly scanRef: string;
}

export interface ScoreResponse {
  readonly score: number;
  readonly maxScore: number;
}

export type ScoreSheet = (request: ScoreRequest, signal: AbortSignal) => Promise<ScoreResponse>;

/** Fixed result, no network. */
export const fixedScoreSheet: ScoreSheet = async () => ({ score: 42, maxScore: 100 });

export interface ScoringService {
  readonly scoreSheet: ScoreSheet;
}
