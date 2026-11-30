import { jsonCodec } from "@superdurable/dex";

export const MAX_CONCURRENT_GRADINGS = 10; // scoring license
export const MAX_WAITING_SHEETS = 2000;
/** How often an open session checks that its running gradings can still report. */
export const RECONCILE_INTERVAL_MS = 15 * 60_000;

export interface SessionStart {
  readonly sheetIds: readonly string[];
}
export interface GradingRequest {
  readonly gradingNumber: string;
  readonly sessionFlowId: string;
  readonly sheetId: string;
  /** false for a markers' regrade: the session already counted this sheet. */
  readonly reportToSession: boolean;
}
export interface GradingOutcome extends GradingRequest {
  readonly failed: boolean;
  readonly score?: number;
}
export interface GradingReport {
  readonly gradingNumber: string;
  readonly failed: boolean;
}
export interface GradingRecord {
  readonly gradingNumber: string;
  readonly sessionFlowId: string;
  readonly sheetId: string;
  readonly status: "grading" | "graded" | "failed";
  readonly score?: number;
  readonly isRegrade: boolean;
}
export interface SessionCounts {
  readonly graded: number;
  readonly failed: number;
  readonly grading: number;
  readonly waiting: number;
  readonly accepted: number;
  readonly open: boolean;
}
export type SubmitResult = "accepted" | "full" | "ended";

export function asObject<T>(typeName: string, value: unknown, check: (c: any) => boolean): T {
  if (typeof value !== "object" || value === null || !check(value)) throw new TypeError(`invalid ${typeName}`);
  return value as T;
}
export const sessionStartCodec = jsonCodec<SessionStart>({
  typeName: "SessionStart",
  decode: (v) => asObject("SessionStart", v, (c) => Array.isArray(c.sheetIds)),
});
export const gradingRequestCodec = jsonCodec<GradingRequest>({
  typeName: "GradingRequest",
  decode: (v) => asObject("GradingRequest", v, (c) => typeof c.gradingNumber === "string" && typeof c.sheetId === "string"),
});
export const gradingOutcomeCodec = jsonCodec<GradingOutcome>({
  typeName: "GradingOutcome",
  decode: (v) => asObject("GradingOutcome", v, (c) => typeof c.gradingNumber === "string" && typeof c.failed === "boolean"),
});
export const gradingReportCodec = jsonCodec<GradingReport>({
  typeName: "GradingReport",
  decode: (v) => asObject("GradingReport", v, (c) => typeof c.gradingNumber === "string" && typeof c.failed === "boolean"),
});
export const gradingRecordCodec = jsonCodec<GradingRecord>({
  typeName: "GradingRecord",
  decode: (v) => asObject("GradingRecord", v, (c) => typeof c.gradingNumber === "string"),
});
export const sessionCountsCodec = jsonCodec<SessionCounts>({
  typeName: "SessionCounts",
  decode: (v) => asObject("SessionCounts", v, (c) => typeof c.graded === "number"),
});
export const stringListCodec = jsonCodec<string[]>({
  typeName: "StringList",
  decode: (v) => {
    if (!Array.isArray(v)) throw new TypeError("invalid StringList");
    return v as string[];
  },
});

/** The external scoring service. Replaced by a fixed-result function here. */
export interface ScoringService {
  scoreSheet(sheetId: string, signal: AbortSignal): Promise<{ readonly score: number }>;
}
/** Delivers a grading result to its session; implemented where the Client lives. */
export interface SessionReporter {
  reportGrading(sessionFlowId: string, report: GradingReport): Promise<void>;
}
/** Starts and inspects gradings; implemented where the Client lives. */
export interface GradingGateway {
  startGrading(request: GradingRequest): Promise<void>;
  /** Terminal state of a grading that is no longer running, or undefined while it runs. */
  readFinishedGrading(gradingNumber: string): Promise<GradingReport | undefined>;
}
