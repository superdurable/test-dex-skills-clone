export interface TestFlags {
  readonly failOpenDraft?: boolean;
  readonly obsolete?: boolean;
  readonly failSave?: boolean;
}

export interface Adjustment {
  readonly departmentId: string;
  readonly amountCents: number;
  readonly flags?: TestFlags;
}

export interface RoundInput {
  readonly roundId: string;
  readonly adjustments: readonly Adjustment[];
}

export type OutcomeStatus = "saved" | "failed" | "withdrawn";

export interface Outcome {
  readonly departmentId: string;
  readonly status: OutcomeStatus;
  readonly detail: string;
  /** When applying began (draft stage dispatched); null if it never began. */
  readonly startedAt: string | null;
  readonly finishedAt: string;
}

export interface RoundState {
  readonly roundId: string;
  readonly departments: readonly string[];
  readonly outcomes: readonly Outcome[];
}

export interface RoundReport {
  readonly roundId: string;
  readonly text: string;
  readonly outcomes: readonly Outcome[];
}
