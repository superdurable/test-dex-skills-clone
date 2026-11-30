import type { Visit } from "./home-visit.js";

export type ProviderStatus = "scheduled" | "pass" | "fail" | "cancelled";

export class VisitService {
  private readonly endpoint: string;

  constructor(baseUrl: string) {
    const url = new URL(baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
    }
    this.endpoint = `${url.href.replace(/\/$/, "")}/visits/home-visits`;
  }

  book(visit: Visit, reference: string, signal?: AbortSignal): Promise<ProviderStatus> {
    return this.call(this.endpoint, "POST", visit.visitNumber, signal, {
      reference,
      visit_number: visit.visitNumber,
      application_number: visit.applicationNumber,
      applicant: visit.applicant,
      animal: visit.animal,
    });
  }

  status(number: string, signal?: AbortSignal): Promise<ProviderStatus> {
    return this.call(`${this.endpoint}/${encodeURIComponent(number)}`, "GET", number, signal);
  }

  cancel(number: string, signal?: AbortSignal): Promise<ProviderStatus> {
    return this.call(
      `${this.endpoint}/${encodeURIComponent(number)}/cancellation`, "POST", number, signal,
    );
  }

  private async call(
    url: string,
    method: string,
    number: string,
    signal?: AbortSignal,
    body?: object,
  ): Promise<ProviderStatus> {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetch(url, {
      method,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { accept: "application/json", "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      throw new Error(`Visit service ${method} returned HTTP ${response.status}`);
    }
    const result = await response.json() as { visit_number?: unknown; status?: unknown };
    if (result.visit_number !== number ||
      (result.status !== "scheduled" && result.status !== "pass" &&
        result.status !== "fail" && result.status !== "cancelled")) {
      throw new Error("Visit service returned an invalid status");
    }
    return result.status;
  }
}
