// External services are replaced by functions with fixed results. No real service is called.

export type VisitVerdict = "pending" | "passed" | "failed";

export interface VisitService {
  /** Asks the visit service to send a visitor. Idempotent per visit number. */
  requestVisit(visitNumber: string, signal: AbortSignal): Promise<void>;
  /** Reads the visit result. */
  getVisitResult(visitNumber: string, signal: AbortSignal): Promise<VisitVerdict>;
  /** Cancels the request so that no visitor is sent. Idempotent per visit number. */
  cancelVisit(visitNumber: string, signal: AbortSignal): Promise<void>;
}

/**
 * Fixed results chosen by the visit number:
 * contains "slow" -> never finishes; contains "fail" -> failed; anything else -> passed.
 */
export const fixedVisitService: VisitService = {
  requestVisit: async () => undefined,
  getVisitResult: async (visitNumber) => {
    if (visitNumber.includes("slow")) {
      return "pending";
    }
    return visitNumber.includes("fail") ? "failed" : "passed";
  },
  cancelVisit: async () => undefined,
};
