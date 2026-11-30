export interface VisitDetails {
  visitNumber: string;
  applicationNumber?: string;
  applicant?: string;
  animal?: string;
}

export type ProviderStatus = "scheduled" | "pass" | "fail" | "cancelled";

export class VisitService {
  private readonly base: URL;

  constructor(baseUrl: string) {
    this.base = new URL(baseUrl);
  }

  book(visit: VisitDetails, reference: string, signal: AbortSignal): Promise<ProviderStatus> {
    return this.request("/visits/home-visits", signal, {
      reference,
      visit_number: visit.visitNumber,
      application_number: visit.applicationNumber,
      applicant: visit.applicant,
      animal: visit.animal,
    });
  }

  status(visitNumber: string, signal: AbortSignal): Promise<ProviderStatus> {
    return this.request(this.path(visitNumber), signal);
  }

  cancel(visitNumber: string, signal: AbortSignal): Promise<ProviderStatus> {
    return this.request(this.path(visitNumber) + "/cancellation", signal, {});
  }

  private path(visitNumber: string): string {
    return "/visits/home-visits/" + encodeURIComponent(visitNumber);
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<ProviderStatus> {
    const response = await fetch(new URL(path, this.base), {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Visit service returned HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    const status = (payload as { status?: unknown } | null)?.status;
    if (status !== "scheduled" && status !== "pass" && status !== "fail" && status !== "cancelled") {
      throw new Error("Visit service returned an unknown status");
    }
    return status;
  }
}
