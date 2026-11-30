/** Business types shared by the study Flow, the fieldwork Flow, and the controller. */

import { createHash } from "node:crypto";

export type StudyKind = "full" | "quick";

export interface SurveyStudy {
  readonly studyNumber: string;
  readonly questionnaire: string;
  readonly kind: StudyKind;
  readonly panelIds: readonly string[];
}

/** The start input of one fieldwork and its persisted business identity. Its Flow ID is the fieldwork number. */
export interface FieldworkRequest {
  readonly fieldworkNumber: string;
  readonly questionnaire: string;
  readonly panelId: string;
  /** The study to report to; absent when another team started the fieldwork. */
  readonly studyFlowId?: string;
}

export interface FieldworkResult {
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly responseCount: number;
}

/** The result a fieldwork still has to send to its study. */
export interface PendingFieldworkReport {
  readonly result: FieldworkResult;
  readonly studyFlowId?: string;
}

/** What a fieldwork run sends to its study before it completes. */
export interface FieldworkReport {
  readonly fieldworkNumber: string;
  readonly runId: string;
  readonly responseCount: number;
}

/**
 * The study's record of one fieldwork, keyed by its fieldwork number. runId is the claimed run.
 * A report only caches responseCount; a read of the claimed run fills the terminal status.
 */
export interface FieldworkRecord {
  readonly panelId: string;
  readonly status: string;
  readonly runId?: string;
  readonly responseCount?: number;
}

/** The input of the Step that tracks one claimed fieldwork run. */
export interface TrackedFieldwork {
  readonly fieldworkNumber: string;
  readonly runId: string;
  /** True after a report arrived while the run still ran. */
  readonly confirmSoon?: boolean;
}

/** What the unlocked start Step found: the run to claim, or none. */
export interface FieldworkStartResult {
  readonly request: FieldworkRequest;
  /** The started or matching run; absent when another request owns the number. */
  readonly runId?: string;
}

/** A terminal state the unlocked tracking Step read for a claimed run. */
export interface FieldworkEndObservation {
  readonly fieldworkNumber: string;
  readonly runId: string;
  readonly ended: FieldworkRecord;
}

/** One claimed fieldwork on a closing study's stop list, with its record. */
export interface FieldworkStopItem {
  readonly fieldworkNumber: string;
  readonly record: FieldworkRecord;
}

/** The committed stop list, or the outcomes after the stops. */
export interface FieldworkStopList {
  readonly items: readonly FieldworkStopItem[];
}

/** The input of the Step that waits for every start decision. */
export interface AdmissionWait {
  readonly kind: StudyKind;
  readonly panelCount: number;
}

/** The input of the Step that closes a study. */
export interface QuorumWait {
  /** Ended admitted fieldwork: all of it for a full study, half of the panels (rounded up, at most the admitted count) for a quick one. */
  readonly endedNeeded: number;
}

/** One panel whose fieldwork ended: with a response count, or failed. */
export interface EndedPanel {
  readonly panelId: string;
  readonly fieldworkNumber: string;
  /** completed, failed, canceled, terminated, or unavailable. */
  readonly status: string;
  readonly failed: boolean;
  readonly responseCount?: number;
}

export interface StudyReport {
  readonly studyNumber: string;
  readonly kind: StudyKind;
  readonly closed: boolean;
  readonly endedPanels: readonly EndedPanel[];
  readonly stoppedFieldworkNumbers: readonly string[];
  /** Numbers that could not be started because another request owns them. */
  readonly rejectedFieldworkNumbers: readonly string[];
}

/** How the study reads a fieldwork that has not been seen to end. */
export interface TrackingIntervals {
  /** The normal interval between reads; it catches failures, timeouts, and stops. */
  readonly reconcileMs: number;
  /** The shorter interval after a report arrived while the fieldwork still ran. */
  readonly confirmMs: number;
}

export const DEFAULT_TRACKING_INTERVALS: TrackingIntervals = { reconcileMs: 60 * 60 * 1000, confirmMs: 30_000 };

export const MIN_PANELS = 2;
export const MAX_PANELS = 500;

/** Every fieldwork ends on its own after 30 days. */
export const FIELDWORK_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;

export const FIELDWORK_FLOW_TYPE = "FieldworkFlow";

/** The study has not decided the start yet. */
export const FIELDWORK_PENDING = "pending";
/** The study started or claimed this run and has not seen it end. */
export const FIELDWORK_STARTED = "started";
/** Another request owns the number: an admission failure that never counts toward the quorum. */
export const FIELDWORK_REJECTED = "rejected";
/** The claimed run can no longer be read. */
export const FIELDWORK_UNAVAILABLE = "unavailable";
/** The study asked the claimed run to stop when it closed. */
export const FIELDWORK_STOPPED_AT_CLOSE = "stopped";
/** The claimed run is on the committed stop list of a closing study. */
export const FIELDWORK_STOPPING = "stopping";

/** Asks one specific fieldwork run to end through its own Steps. */
export interface StopFieldworkRequest {
  /** The run to stop; any other run under the same fieldwork number ignores the request. */
  readonly runId: string;
  readonly reason: string;
  /** The stopping study's stop Request ID; the run records it with the stop. */
  readonly stopSource: string;
}

/** The stop Request ID a study uses for one claimed run. */
export function fieldworkStopSource(studyFlowId: string, runId: string): string {
  return `stop:${studyFlowId}:${runId}`;
}

/**
 * The fieldwork number of one panel of a study; it is the fieldwork's Flow ID.
 * The prefix is the study number's length in UTF-8 bytes, so ("A-B", "C") and ("A", "B-C") differ.
 */
export function fieldworkNumberOf(studyNumber: string, panelId: string): string {
  return `fieldwork-${Buffer.byteLength(studyNumber, "utf8")}-${studyNumber}-${panelId}`;
}

/** The searchable business identity of one fieldwork request; every start writes it. */
export function fieldworkAssignmentKey(request: FieldworkRequest): string {
  return requestIdOf(
    "assignment",
    request.fieldworkNumber,
    request.questionnaire,
    request.panelId,
    request.studyFlowId ?? "",
  );
}

export function quorumOf(panelCount: number): number {
  return Math.ceil(panelCount / 2);
}

export function fieldworkRequests(studyFlowId: string, study: SurveyStudy): FieldworkRequest[] {
  return study.panelIds.map((panelId) => ({
    fieldworkNumber: fieldworkNumberOf(study.studyNumber, panelId),
    questionnaire: study.questionnaire,
    panelId,
    studyFlowId,
  }));
}

/**
 * Derives a start Request ID from the complete start request.
 * A retried start sends the same ID; any other request for the same Flow ID sends another.
 */
export function requestIdOf(purpose: string, ...parts: unknown[]): string {
  const encoded = JSON.stringify([purpose, ...parts]);
  return `${purpose}:${createHash("sha256").update(encoded).digest("hex")}`;
}

/** Binds the start Request ID to the whole fieldwork start. */
export function fieldworkStartRequestId(request: FieldworkRequest): string {
  return requestIdOf(
    "start-fieldwork",
    FIELDWORK_FLOW_TYPE,
    request.fieldworkNumber,
    request.questionnaire,
    request.panelId,
    request.studyFlowId ?? "",
    FIELDWORK_TIMEOUT_MS / 1000,
    "disallow",
  );
}
