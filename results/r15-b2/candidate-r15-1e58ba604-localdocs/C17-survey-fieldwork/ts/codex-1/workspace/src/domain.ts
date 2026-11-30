import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

export type FieldworkInput = {
  fieldworkNumber: string;
  panelId: string;
  questionnaire: string;
  studyRunId?: string;
  originalRunId?: string;
  previousRunId?: string;
};

export type StopReason = "manual" | "quick" | "timeout" | "service_error";
export type Outcome =
  | { status: "completed"; responseCount: number }
  | { status: "failed" }
  | { status: "stopped"; reason: StopReason };

export type ReportRow = {
  panelId: string;
  fieldworkNumber: string;
} & ({ status: "completed"; responseCount: number } | { status: "failed" });

export type StudyReport =
  | { studyNumber: string; kind: "full"; panels: ReportRow[] }
  | { studyNumber: string; kind: "quick"; endedPanels: ReportRow[]; stoppedFieldworkNumbers: string[] };

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} must be a nonempty string`);
  return value;
}

export function identifier(value: unknown, name: string): string {
  const id = requiredText(value, name);
  if (id.length > 200) throw new TypeError(`${name} must be at most 200 characters`);
  // Reject malformed UTF-16 before it reaches a URL or Dex ID.
  if (!id.isWellFormed()) throw new TypeError(`${name} must be valid Unicode`);
  return id;
}

export function readFieldwork(value: unknown): FieldworkInput {
  const fields = object(value);
  const result: FieldworkInput = {
    fieldworkNumber: identifier(fields.fieldworkNumber, "fieldworkNumber"),
    panelId: identifier(fields.panelId, "panelId"),
    questionnaire: requiredText(fields.questionnaire, "questionnaire"),
  };
  for (const key of ["studyRunId", "previousRunId", "originalRunId"] as const) {
    if (fields[key] !== undefined) result[key] = identifier(fields[key], key);
  }
  return result;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export const fieldworkCodec = jsonCodec({ typeName: "FieldworkInput", decode: readFieldwork });
function flowId(domain: string, number: string): string {
  if (/^[A-Za-z0-9_-]{1,120}$/.test(number)) return `${domain}-${number}`;
  return `${domain}_encoded-${digest(number)}`;
}

export const studyFlowId = (studyNumber: string) => flowId("study", studyNumber);
export const fieldworkFlowId = (fieldworkNumber: string) => flowId("fieldwork", fieldworkNumber);
export const STUDY_FIELDWORK_PREFIX = "FW-S-";
export const fieldworkNumberForPanel = (studyRunId: string, panelId: string) =>
  STUDY_FIELDWORK_PREFIX + digest([studyRunId, panelId]).slice(0, 32);
