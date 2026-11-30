import { jsonCodec } from "@superdurable/dex";

import type { Traveler, VisaApplication } from "./visa-application-flow.js";
export type { Traveler, VisaDocument, VisaApplication } from "./visa-application-flow.js";

export type PortalCheckStatus = "received" | "in review" | "approved" | "refused";

/** One observed security-check status; seq orders the changes. */
export interface CheckState {
  readonly seq: number;
  readonly status: PortalCheckStatus;
}

export type ApplicationStatus =
  | "submitting"
  | "submission failed"
  | "security check"
  | "check overdue"
  | "refused"
  | "awaiting pickup slot"
  | "completed"
  | "expired";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export const applicationCodec = jsonCodec<VisaApplication>({
  typeName: "VisaApplication",
  decode: (value) => {
    if (!isObject(value) || typeof value.applicationNumber !== "string" || !isObject(value.traveler) || !Array.isArray(value.documents)) {
      throw new TypeError("invalid VisaApplication");
    }
    return value as unknown as VisaApplication;
  },
});

export const travelerCodec = jsonCodec<Traveler>({
  typeName: "Traveler",
  decode: (value) => {
    if (!isObject(value) || typeof value.name !== "string" || typeof value.email !== "string") {
      throw new TypeError("invalid Traveler");
    }
    return value as unknown as Traveler;
  },
});

export const checkStateCodec = jsonCodec<CheckState>({
  typeName: "CheckState",
  decode: (value) => {
    if (!isObject(value) || typeof value.seq !== "number" || typeof value.status !== "string") {
      throw new TypeError("invalid CheckState");
    }
    return value as unknown as CheckState;
  },
});
