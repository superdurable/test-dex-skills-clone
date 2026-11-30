export interface VisitDetails {
  visitNumber: string;
  applicationNumber?: string;
  applicant?: string;
  animal?: string;
}

export type ProviderStatus = "scheduled" | "pass" | "fail" | "cancelled";

export class VisitService {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl);
  }

  book(visit: VisitDetails, reference: string, signal: AbortSignal) {
    return this.request("/visits/home-visits", visit.visitNumber, signal, {
      reference,
      visit_number: visit.visitNumber,
      application_number: visit.applicationNumber,
      applicant: visit.applicant,
      animal: visit.animal,
    });
  }

  status(visitNumber: string, signal: AbortSignal) {
    return this.request(this.visitPath(visitNumber), visitNumber, signal);
  }

  cancel(visitNumber: string, signal: AbortSignal) {
    return this.request(this.visitPath(visitNumber) + "/cancellation", visitNumber, signal, {});
  }

  private visitPath(visitNumber: string) {
    return `/visits/home-visits/${encodeURIComponent(visitNumber)}`;
  }

  private async request(
    path: string,
    visitNumber: string,
    signal: AbortSignal,
    body?: object,
  ): Promise<ProviderStatus> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    });
    if (!response.ok) throw new Error(`Visit service returned HTTP ${response.status}`);
    const result: unknown = await response.json();
    if (
      result && typeof result === "object" && "visit_number" in result &&
      result.visit_number === visitNumber && "status" in result
    ) {
      const { status } = result;
      if (status === "scheduled" || status === "pass" || status === "fail" || status === "cancelled") {
        return status;
      }
    }
    throw new Error("Unexpected visit service response");
  }
}
