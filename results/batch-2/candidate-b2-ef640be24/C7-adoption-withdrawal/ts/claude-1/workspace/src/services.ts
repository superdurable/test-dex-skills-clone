// Fake external services: fixed results, no real calls.

export type VisitResult = "pending" | "pass" | "fail";

/** What the visit service reports for one home visit. */
export interface VisitService {
  getVisitResult(visitNumber: string, signal: AbortSignal): Promise<VisitResult>;
}

/**
 * Fixed results chosen by the visit number's suffix, so every journey is reproducible:
 * "-slow" never finishes, "-fail" fails, anything else passes.
 */
export const fakeVisitService: VisitService = {
  async getVisitResult(visitNumber) {
    if (visitNumber.endsWith("-slow")) return "pending";
    if (visitNumber.endsWith("-fail")) return "fail";
    return "pass";
  },
};
