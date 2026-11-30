import { jsonCodec } from "@superdurable/dex";

export const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface FieldworkInput {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
  /** Flow ID of the study to notify when this fieldwork ends (optional). */
  readonly studyFlowId?: string;
}

export type OutcomeStatus = "completed" | "failed" | "stopped" | "timed_out";

export interface FieldworkOutcome {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly status: OutcomeStatus;
  readonly responseCount?: number;
}

export interface OutcomeWithStudy {
  readonly outcome: FieldworkOutcome;
  readonly studyFlowId?: string;
}

export interface StudyInput {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: "full" | "quick";
  readonly panels: readonly string[];
}

export interface ReportEntry {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  /** completed with responseCount, or failed / stopped / timed_out. */
  readonly status: OutcomeStatus;
  readonly responseCount?: number;
}

export interface StudyReport {
  readonly studyNumber: string;
  readonly kind: "full" | "quick";
  /** Full: every panel. Quick: the panels whose fieldwork ended before closing. */
  readonly panels: readonly ReportEntry[];
  /** Quick only: fieldwork numbers that were stopped at close. */
  readonly stoppedFieldwork: readonly string[];
}

export const fieldworkNumberFor = (studyNumber: string, panelId: string): string => `FW-${studyNumber}-${panelId}`;
export const studyFlowIdFor = (studyNumber: string): string => `study-${studyNumber}`;

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export const fieldworkInputCodec = jsonCodec<FieldworkInput>({
  typeName: "FieldworkInput",
  decode: (v) => {
    const c = v as Partial<FieldworkInput>;
    if (!isStr(c.fieldworkNumber) || !isStr(c.panelId) || typeof c.questionnaire !== "string") throw new TypeError("invalid FieldworkInput");
    return { fieldworkNumber: c.fieldworkNumber, panelId: c.panelId, questionnaire: c.questionnaire, studyFlowId: c.studyFlowId };
  },
});
export const outcomeCodec = jsonCodec<FieldworkOutcome>({
  typeName: "FieldworkOutcome",
  decode: (v) => {
    const c = v as Partial<FieldworkOutcome>;
    if (!isStr(c.fieldworkNumber) || typeof c.panelId !== "string" || !isStr(c.status)) throw new TypeError("invalid FieldworkOutcome");
    return c as FieldworkOutcome;
  },
});
export const outcomeWithStudyCodec = jsonCodec<OutcomeWithStudy>({
  typeName: "OutcomeWithStudy",
  decode: (v) => {
    const c = v as Partial<OutcomeWithStudy>;
    if (!c.outcome) throw new TypeError("invalid OutcomeWithStudy");
    return c as OutcomeWithStudy;
  },
});
export const studyInputCodec = jsonCodec<StudyInput>({
  typeName: "StudyInput",
  decode: (v) => {
    const c = v as Partial<StudyInput>;
    if (!isStr(c.studyNumber) || typeof c.questionnaire !== "string" || (c.kind !== "full" && c.kind !== "quick") || !Array.isArray(c.panels)) {
      throw new TypeError("invalid StudyInput");
    }
    return c as StudyInput;
  },
});
export const resultsCodec = jsonCodec<Record<string, FieldworkOutcome>>({
  typeName: "StudyResults",
  decode: (v) => (v ?? {}) as Record<string, FieldworkOutcome>,
});
export const runsCodec = jsonCodec<Record<string, string>>({
  typeName: "StudyRuns",
  decode: (v) => (v ?? {}) as Record<string, string>,
});
export const reportCodec = jsonCodec<StudyReport>({
  typeName: "StudyReport",
  decode: (v) => v as StudyReport,
});
export const stringListCodec = jsonCodec<string[]>({
  typeName: "StringList",
  decode: (v) => (Array.isArray(v) ? (v as string[]) : []),
});
