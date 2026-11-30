export const MAX_GRADING = 10;
export const MAX_WAITING = 2_000;
export const HOUR_MS = 3_600_000;

export interface Sheet {
  sheet_id: string;
  candidate_number: string;
}

export interface GradingIdentity {
  gradingNumber: string;
  sessionNumber: string;
  sheet: Sheet;
}

export type ScoringOutcome =
  | { status: "graded"; score: number }
  | { status: "failed"; error: string };

export type GradeState = GradingIdentity & {
  revision: number;
} & ({ status: "grading" } | ScoringOutcome);

export type Work =
  | ({ kind: "firstGrade" } & GradingIdentity)
  | { kind: "regrade"; gradingNumber: string; expectedRevision: number };

export const gradingId = (gradingNumber: string) => `grading-${gradingNumber}`;
