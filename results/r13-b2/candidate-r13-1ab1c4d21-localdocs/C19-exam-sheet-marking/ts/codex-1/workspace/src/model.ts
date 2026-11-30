import { createHash } from "node:crypto";

export const MAX_GRADING = 10;
export const MAX_WAITING = 2_000;
export const SCORING_TIMEOUT_MS = 3_605_000;

export interface Sheet {
  readonly sheet_id: string;
  readonly candidate_number: string;
}

export interface GradingJob extends Sheet {
  readonly session_number: string;
  readonly grading_number: string;
  readonly request_id: string;
  readonly previous_run_id?: string;
  readonly previously_graded?: boolean;
}

export type Grade =
  | { readonly status: "graded"; readonly sheet_id: string; readonly score: number }
  | { readonly status: "failed"; readonly error: string };

export function key(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

const encodeNumber = (number: string): string => Buffer.from(number).toString("base64url");

export const sessionId = (number: string): string => `marking-session-${encodeNumber(number)}`;
export const gradingId = (number: string): string => `grading-job-${encodeNumber(number)}`;
export const regradingId = (number: string): string => `regrading-session-${encodeNumber(number)}`;
