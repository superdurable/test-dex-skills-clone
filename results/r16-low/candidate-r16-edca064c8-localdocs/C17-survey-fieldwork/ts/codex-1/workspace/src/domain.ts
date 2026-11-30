import { createHash } from "node:crypto";

export interface FieldworkRequest {
  fieldworkNumber: string;
  panelId: string;
  questionnaire: string;
}

export interface Panel {
  panelId: string;
  fieldworkNumber: string;
}

export interface StudyRequest {
  studyNumber: string;
  questionnaire: string;
  kind: "full" | "quick";
  panels: Panel[];
}

export type Outcome =
  | { status: "completed"; responseCount: number }
  | { status: "failed"; reason: "panel_failure" | "run_unavailable" }
  | { status: "stopped"; reason: "requested" | "deadline" | "panel_stopped" };

function flowId(prefix: string, number: string): string {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(number)
    ? `${prefix}-id-${number}`
    : `${prefix}-hash-${requestKey(number)}`;
}

export const studyId = (number: string) => flowId("study", number);
export const fieldworkId = (number: string) => flowId("fieldwork", number);

export function requestKey(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export class InputError extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InputError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function requiredString(value: unknown, field: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || !value.isWellFormed()) {
    throw new InputError(`${field} must be a nonblank string of at most ${max} characters`);
  }
  return value;
}

export function fieldworkRequest(value: unknown): FieldworkRequest {
  const input = object(value);
  return {
    fieldworkNumber: requiredString(input.fieldworkNumber, "fieldworkNumber", 300),
    panelId: requiredString(input.panelId, "panelId", 128),
    questionnaire: requiredString(input.questionnaire, "questionnaire", 32_000),
  };
}

export function studyRequest(value: unknown): StudyRequest {
  const input = object(value);
  const studyNumber = requiredString(input.studyNumber, "studyNumber", 128);
  const questionnaire = requiredString(input.questionnaire, "questionnaire", 32_000);
  const { kind, panels } = input;
  if (kind !== "full" && kind !== "quick") throw new InputError("kind must be full or quick");
  if (!Array.isArray(panels) || panels.length < 2 || panels.length > 500) {
    throw new InputError("panels must contain 2 to 500 entries");
  }
  const normalized = panels.map((value: unknown): Panel => {
    const panel = typeof value === "string" ? { panelId: value } : object(value);
    const panelId = requiredString(panel.panelId, "panelId", 128);
    return {
      panelId,
      fieldworkNumber: panel.fieldworkNumber === undefined
        ? `FW-${studyNumber}-${panelId}`
        : requiredString(panel.fieldworkNumber, "fieldworkNumber", 300),
    };
  });
  if (new Set(normalized.map(p => p.panelId)).size !== normalized.length ||
      new Set(normalized.map(p => p.fieldworkNumber)).size !== normalized.length) {
    throw new InputError("Panel IDs and fieldwork numbers must each be unique within a study");
  }
  return { studyNumber, questionnaire, kind, panels: normalized };
}
