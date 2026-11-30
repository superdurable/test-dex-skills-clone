import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

export interface Panel {
  panelId: string;
  fieldworkNumber: string;
}

export interface FieldworkRequest extends Panel {
  questionnaire: string;
}

export interface StudyRequest {
  studyNumber: string;
  questionnaire: string;
  kind: "full" | "quick";
  panels: Panel[];
}

export type StopReason = "manual" | "quick-study" | "deadline";
export type FieldworkOutcome =
  | { status: "completed"; responseCount: number }
  | { status: "failed"; reason: "panel-service" | "run-unavailable" }
  | { status: "stopped"; reason: StopReason | "panel-service" };

export class InputError extends Error {}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new InputError(`${name} must be a nonempty string`);
  }
  return value;
}

export function numberId(value: unknown, name: string): string {
  const result = requiredString(value, name);
  if (Buffer.byteLength(result) > 256) {
    throw new InputError(`${name} exceeds 256 bytes`);
  }
  try {
    encodeURIComponent(result);
  } catch {
    throw new InputError(`${name} must contain valid Unicode`);
  }
  return result;
}

function parsePanel(value: unknown): Panel {
  const input = object(value);
  return {
    panelId: requiredString(input.panelId, "panelId"),
    fieldworkNumber: numberId(input.fieldworkNumber, "fieldworkNumber"),
  };
}

export function parseFieldwork(value: unknown): FieldworkRequest {
  const input = object(value);
  return { ...parsePanel(input), questionnaire: requiredString(input.questionnaire, "questionnaire") };
}

export function parseStudy(value: unknown): StudyRequest {
  const input = object(value);
  const { kind } = input;
  if (kind !== "full" && kind !== "quick") {
    throw new InputError("kind must be full or quick");
  }
  if (!Array.isArray(input.panels) || input.panels.length < 2 || input.panels.length > 500) {
    throw new InputError("panels must contain between 2 and 500 entries");
  }
  const panels = input.panels.map(parsePanel);
  if (new Set(panels.map(panel => panel.panelId)).size !== panels.length ||
      new Set(panels.map(panel => panel.fieldworkNumber)).size !== panels.length) {
    throw new InputError("Panel IDs and fieldwork numbers must each be unique in a study");
  }
  return {
    studyNumber: numberId(input.studyNumber, "studyNumber"),
    questionnaire: requiredString(input.questionnaire, "questionnaire"),
    kind,
    panels,
  };
}

export const fieldworkRequestCodec = jsonCodec<FieldworkRequest>({
  typeName: "FieldworkRequest",
  decode: parseFieldwork,
});
export const studyRequestCodec = jsonCodec<StudyRequest>({ typeName: "StudyRequest", decode: parseStudy });

export function fingerprint(...values: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

export function fieldworkId(number: string): string {
  return `fieldwork-${Buffer.from(number).toString("base64url")}`;
}

export function studyId(number: string): string {
  return `study-${Buffer.from(number).toString("base64url")}`;
}
