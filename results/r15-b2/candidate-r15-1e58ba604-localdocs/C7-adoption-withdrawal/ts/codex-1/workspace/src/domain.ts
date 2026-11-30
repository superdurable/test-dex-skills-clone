import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

import type { Application } from "./adoption.js";
import type { Visit } from "./home-visit.js";

export type CounselorDecision = "approve" | "decline";

export class InputError extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InputError("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

export function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new InputError(`${name} must be a nonempty string of at most 256 characters`);
  }
  return value;
}

function optionalText(value: unknown, name: string): string | undefined {
  return value === undefined ? undefined : requiredText(value, name);
}

export function parseApplication(value: unknown): Application {
  const input = object(value);
  return {
    applicationNumber: requiredText(input.applicationNumber, "applicationNumber"),
    applicant: requiredText(input.applicant, "applicant"),
    animal: requiredText(input.animal, "animal"),
  };
}

export function parseVisit(value: unknown): Visit {
  const input = object(value);
  return {
    visitNumber: requiredText(input.visitNumber, "visitNumber"),
    applicationNumber: optionalText(input.applicationNumber, "applicationNumber"),
    applicant: optionalText(input.applicant, "applicant"),
    animal: optionalText(input.animal, "animal"),
  };
}

export function parseDecision(value: unknown): CounselorDecision {
  const { decision } = object(value);
  if (decision === "approve" || decision === "decline") return decision;
  throw new InputError("decision must be approve or decline");
}

export const applicationCodec = jsonCodec<Application>({
  typeName: "Application",
  decode: parseApplication,
});

export const visitCodec = jsonCodec<Visit>({
  typeName: "Visit",
  decode: parseVisit,
});

export function stableKey(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function flowId(prefix: string, number: string): string {
  if (/^[a-zA-Z0-9_-]{1,100}$/.test(number)) return `${prefix}-${number}`;
  return `${prefix}_encoded-${stableKey([number])}`;
}

export function applicationFlowId(number: string): string {
  return flowId("adoption", number);
}

export function visitFlowId(number: string): string {
  return flowId("home-visit", number);
}

export function applicationVisit(application: Application): Visit {
  return {
    ...application,
    visitNumber: `adoption-${stableKey([application.applicationNumber])}`,
  };
}

export function sameVisit(left: Visit, right: Visit): boolean {
  return left.visitNumber === right.visitNumber &&
    left.applicationNumber === right.applicationNumber &&
    left.applicant === right.applicant &&
    left.animal === right.animal;
}

// Poll promptly at first, then reduce polling for visits that take days.
export function pollDelay(startedAt: number): number {
  const elapsed = Date.now() - startedAt;
  if (elapsed < 60_000) return 1_000;
  if (elapsed < 60 * 60_000) return 30_000;
  return 5 * 60_000;
}
