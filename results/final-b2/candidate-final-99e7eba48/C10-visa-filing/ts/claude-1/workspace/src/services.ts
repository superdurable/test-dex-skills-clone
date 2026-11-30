// External services are replaced by functions that return fixed results.

export type PortalStatus = "received" | "in review" | "approved" | "refused";

export interface Portal {
  /** Idempotent on `reference`: repeats with the same reference are one submission. */
  submitApplication(reference: string, payload: unknown, signal?: AbortSignal): Promise<{ caseNumber: string }>;
  lookupStatus(caseNumber: string, signal?: AbortSignal): Promise<PortalStatus>;
  /** Idempotent on `reference`. */
  withdrawCase(caseNumber: string, reference: string, signal?: AbortSignal): Promise<void>;
}

export interface Notifier {
  notifyStaff(subject: string, detail: string): Promise<void>;
  notifyTraveler(email: string, subject: string): Promise<void>;
}

export interface Services {
  readonly portal: Portal;
  readonly notifier: Notifier;
  /** Pause between status lookups, in milliseconds. */
  readonly pollIntervalMs: number;
}

export const fixedServices: Services = {
  pollIntervalMs: 5_000,
  portal: {
    submitApplication: async (reference) => ({ caseNumber: `CASE-${reference}` }),
    lookupStatus: async () => "approved",
    withdrawCase: async () => undefined,
  },
  notifier: {
    notifyStaff: async () => undefined,
    notifyTraveler: async () => undefined,
  },
};
