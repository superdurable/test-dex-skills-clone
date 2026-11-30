import { createHash } from "node:crypto";
import { jsonCodec } from "@superdurable/dex";

export const MAX_GRADING = 10;
export const MAX_WAITING = 2_000;
export const ONE_HOUR_MS = 60 * 60_000;

export interface Sheet {
  sheetId: string;
  candidateNumber: string;
}

export interface GradingRequest extends Sheet {
  sessionNumber: string;
  gradingNumber: string;
  requestId: string;
  kind: "first-grade" | "regrade";
  previousScore?: number;
}

export const gradingRequestCodec = jsonCodec<GradingRequest>({ typeName: "GradingRequest" });

export function operationId(...parts: string[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

export function sessionFlowId(sessionNumber: string): string {
  return `marking-${Buffer.from(sessionNumber).toString("base64url")}`;
}

export function regradeFlowId(sessionNumber: string): string {
  return `regrades-${Buffer.from(sessionNumber).toString("base64url")}`;
}

export function gradingFlowId(gradingNumber: string): string {
  return `grading-${operationId(gradingNumber)}`;
}

export function sessionOfGradingNumber(gradingNumber: string): string | undefined {
  const match = /^([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]{43}$/.exec(gradingNumber);
  if (!match?.[1]) return undefined;
  const sessionNumber = Buffer.from(match[1], "base64url").toString("utf8");
  if (Buffer.from(sessionNumber).toString("base64url") === match[1]) return sessionNumber;
}

export function firstGrade(sheet: Sheet, sessionNumber: string, batchId: string, index: number): GradingRequest {
  const requestId = operationId(batchId, String(index));
  return {
    ...sheet,
    sessionNumber,
    requestId,
    gradingNumber: `${Buffer.from(sessionNumber).toString("base64url")}.${requestId}`,
    kind: "first-grade",
  };
}
