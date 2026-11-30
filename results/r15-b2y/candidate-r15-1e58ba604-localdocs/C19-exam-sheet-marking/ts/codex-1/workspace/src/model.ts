import { createHash } from "node:crypto";

export const GRADING_SLOTS = 10;
export const WAITING_CAPACITY = 2_000;
export const HOUR_MS = 60 * 60_000;

export interface Sheet {
  sheetId: string;
  candidateNumber: string;
}

export interface Work extends Sheet {
  sessionNumber: string;
  gradingNumber: string;
  attemptId: string;
  kind: "initial" | "regrade";
}

export type Outcome =
  | { status: "graded"; score: number; firstSuccess?: boolean }
  | { status: "failed"; error: string };

export interface Assignment {
  work: Work;
  dispatcherId: string;
}

export interface Notice {
  attemptId: string;
  outcome: Outcome;
}

export function key(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export function dispatcherId(sessionNumber: string, kind: "marking" | "regrades" = "marking"): string {
  return `exam-${kind}-${key(sessionNumber)}`;
}

export function initialWork(sessionNumber: string, sheet: Sheet): Work {
  const gradingNumber = `GR-${key(sessionNumber, sheet.sheetId)}`;
  return { ...sheet, sessionNumber, gradingNumber, attemptId: gradingNumber, kind: "initial" };
}

export function gradeFlowId(gradingNumber: string): string {
  return `exam-grade-${gradingNumber}`;
}

export function fingerprint(work: Work): string {
  return key(work.sessionNumber, work.gradingNumber, work.sheetId, work.candidateNumber, work.kind);
}
