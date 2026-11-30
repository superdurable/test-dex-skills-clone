import { Attribute, AttributeMap, Channel, jsonCodec } from "@superdurable/dex";

export const MAX_CONCURRENT_GRADINGS = 10;
export const MAX_WAITING = 2000;
/** Dex limits one Channel to 1000 pending messages, so the waiting list uses two. */
export const CHANNEL_CAPACITY = 1000;

export interface Sheet {
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export interface SessionState {
  readonly waiting: number;
  readonly inProgress: number;
  readonly graded: number;
  readonly failed: number;
  /** Upper bound of the messages pending in each waiting channel. */
  readonly pendingA: number;
  readonly pendingB: number;
  readonly ended: boolean;
}

export type AdmitOutcome = "accepted" | "duplicate" | "full" | "ended";
export interface AdmitResult {
  readonly outcome: AdmitOutcome;
}

export interface StartInput {
  readonly sessionNumber: string;
  readonly sheets: readonly Sheet[];
}

export interface GradeRequest {
  readonly sessionNumber: string;
  readonly sheetId: string;
  readonly candidateNumber: string;
}

export interface GradeOutcome {
  readonly sheetId: string;
  readonly ok: boolean;
  readonly score?: number;
}

export const sheetCodec = jsonCodec<Sheet>();
export const stateCodec = jsonCodec<SessionState>();

export const sessionState = new Attribute("session-state", stateCodec);
/** Sheets accepted by the session, used to ignore a station's repeated send. */
export const acceptedSheets = new AttributeMap("accepted-sheets", jsonCodec<{ candidateNumber: string }>());
export const waitingA = new Channel("waiting-a", sheetCodec);
export const waitingB = new Channel("waiting-b", sheetCodec);

export const gradingScore = new Attribute("score", jsonCodec<{ score: number }>());

/** The grading number of a sheet; the session length prefix keeps it unambiguous. */
export function gradingNumber(sessionNumber: string, sheetId: string): string {
  return `GR-${sessionNumber.length}-${sessionNumber}-${sheetId}`;
}

/** The session state at its start, written atomically with the Flow's creation. */
export function initialSessionState(sheetCount: number): SessionState {
  return {
    waiting: sheetCount, inProgress: 0, graded: 0, failed: 0,
    pendingA: Math.min(sheetCount, CHANNEL_CAPACITY), pendingB: Math.max(0, sheetCount - CHANNEL_CAPACITY), ended: false,
  };
}
