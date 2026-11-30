import { jsonCodec } from "@superdurable/dex";

export const MAX_CONCURRENT_GRADING = 10; // scoring license
export const MAX_WAITING = 2000; // sheets waiting per session
export const CHANNEL_CAPACITY = 1000; // Dex limit of pending messages per Channel

export interface SheetInput {
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export interface SessionStart {
  readonly sessionNumber: string;
  readonly sheets: readonly SheetInput[];
}

export type SessionPhase = "opening" | "open" | "ended";

export interface Counts {
  readonly phase: SessionPhase;
  readonly waiting: number;
  readonly grading: number;
  readonly graded: number;
  /** Sheets whose grading job ended without a score. They are neither waiting nor being graded. */
  readonly failed: number;
}

export type SheetStatus = "waiting" | "grading" | "graded" | "failed";

export interface SheetRecord {
  readonly sheetId: string;
  readonly candidateNumber: string;
  readonly gradingNumber: string;
  readonly status: SheetStatus;
  readonly score?: number;
}

export type AdmitOutcome = "accepted" | "duplicate" | "full";

export interface AdmitReply {
  /** "open": results apply. "opening": session not ready yet, send again. "ended": refused. */
  readonly session: SessionPhase;
  readonly results: readonly AdmitOutcome[];
}

export interface GradingInput {
  readonly gradingNumber: string;
  readonly sessionNumber: string;
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export interface WorkItem {
  readonly slot: number;
  readonly sheet: SheetInput;
  readonly gradingNumber: string;
}

export interface WorkResult extends WorkItem {
  readonly outcome: "graded" | "failed";
  readonly score?: number;
}

export const gradingNumberFor = (sessionNumber: string, sheetId: string): string =>
  `grading-${sessionNumber}-${sheetId}`;

export const countsCodec = jsonCodec<Counts>({ typeName: "Counts" });
export const sheetRecordCodec = jsonCodec<SheetRecord>({ typeName: "SheetRecord" });
export const sessionStartCodec = jsonCodec<SessionStart>({ typeName: "SessionStart" });
export const sheetInputCodec = jsonCodec<readonly SheetInput[]>({ typeName: "SheetInputs" });
export const admitReplyCodec = jsonCodec<AdmitReply>({ typeName: "AdmitReply" });
export const gradingInputCodec = jsonCodec<GradingInput>({ typeName: "GradingInput" });
export const workItemCodec = jsonCodec<WorkItem>({ typeName: "WorkItem" });
export const workResultCodec = jsonCodec<WorkResult>({ typeName: "WorkResult" });
export const queuedSheetCodec = jsonCodec<SheetInput>({ typeName: "QueuedSheet" });
