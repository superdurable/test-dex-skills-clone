import type { VisitRequest } from "./home-visit.js";

export type ProviderStatus = "scheduled" | "pass" | "fail" | "cancelled";

// The provider uses the literal URL path segment as its visit number.
export function isProviderVisitNumber(visitNumber: string): boolean {
  return /^[A-Za-z0-9._~:-]+$/.test(visitNumber) && visitNumber !== "." && visitNumber !== "..";
}

export class VisitService {
  private readonly collection: URL;

  constructor(baseUrl: string) {
    this.collection = new URL("/visits/home-visits", baseUrl);
  }

  book(visit: VisitRequest, reference: string, signal: AbortSignal) {
    return this.request(this.collection, visit.visitNumber, signal, {
      reference,
      visit_number: visit.visitNumber,
      application_number: visit.applicationNumber,
      applicant: visit.applicant,
      animal: visit.animal,
    });
  }

  status(visitNumber: string, signal: AbortSignal) {
    return this.request(this.visitUrl(visitNumber), visitNumber, signal);
  }

  cancel(visitNumber: string, signal: AbortSignal) {
    const url = this.visitUrl(visitNumber);
    url.pathname += "/cancellation";
    return this.request(url, visitNumber, signal, {});
  }

  private visitUrl(visitNumber: string): URL {
    if (!isProviderVisitNumber(visitNumber)) throw new Error("Visit number is not a valid URL path segment");
    const url = new URL(this.collection);
    url.pathname += "/" + visitNumber;
    return url;
  }

  private async request(
    url: URL, visitNumber: string, signal: AbortSignal, body?: object,
  ): Promise<ProviderStatus> {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Home visit service returned HTTP ${response.status}`);
    }
    const value = await response.json() as { visit_number?: unknown; status?: unknown };
    if (value.visit_number !== visitNumber) {
      throw new Error("Home visit service returned a different visit number");
    }
    switch (value.status) {
      case "scheduled":
      case "pass":
      case "fail":
      case "cancelled":
        return value.status;
      default:
        throw new Error("Home visit service returned an unknown status");
    }
  }
}
