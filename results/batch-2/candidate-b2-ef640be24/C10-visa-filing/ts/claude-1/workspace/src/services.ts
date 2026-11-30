import type { PortalCheckStatus, Traveler, VisaApplication } from "./types.js";

/** Stand-ins for the consulate portal and notifications: fixed results, no real calls. */
export interface ConsulatePortal {
  /** Idempotent on `reference`: repeats with the same reference are one submission. */
  submitApplication(reference: string, application: VisaApplication, signal: AbortSignal): Promise<{ caseNumber: string }>;
  lookupCheckStatus(caseNumber: string, signal: AbortSignal): Promise<PortalCheckStatus>;
  /** Idempotent on `reference`. */
  withdrawCase(reference: string, caseNumber: string | undefined, signal: AbortSignal): Promise<void>;
}

export interface Notifier {
  notifyStaff(reference: string, message: string): Promise<void>;
  notifyTraveler(reference: string, traveler: Traveler, message: string): Promise<void>;
}

export const fakePortal: ConsulatePortal = {
  submitApplication: async () => ({ caseNumber: "CASE-0001" }),
  lookupCheckStatus: async () => "approved",
  withdrawCase: async () => undefined,
};

export const fakeNotifier: Notifier = {
  notifyStaff: async () => undefined,
  notifyTraveler: async () => undefined,
};
