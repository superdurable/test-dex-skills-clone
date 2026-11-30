// HTTP client for the provided home visit service (see SERVICES.md).
export type VisitStatus = "scheduled" | "pass" | "fail" | "cancelled";

export interface BookingRequest {
  readonly reference: string;
  readonly visit_number: string;
  readonly application_number?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

export class VisitService {
  public constructor(private readonly baseUrl: string) {}

  public static fromEnvironment(): VisitService {
    const url = process.env.DEX_TEST_SERVICES_URL;
    if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
    return new VisitService(url.replace(/\/$/, ""));
  }

  public book(request: BookingRequest, signal?: AbortSignal): Promise<VisitStatus> {
    return this.call("POST", "/visits/home-visits", request, signal);
  }

  public status(visitNumber: string, signal?: AbortSignal): Promise<VisitStatus> {
    return this.call("GET", `/visits/home-visits/${encodeURIComponent(visitNumber)}`, undefined, signal);
  }

  public cancel(visitNumber: string, signal?: AbortSignal): Promise<VisitStatus> {
    return this.call("POST", `/visits/home-visits/${encodeURIComponent(visitNumber)}/cancellation`, {}, signal);
  }

  private async call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<VisitStatus> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let parsed: { status?: string; error?: string } = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* non-JSON error body */ }
    if (!response.ok || typeof parsed.status !== "string") {
      throw new Error(`visit service ${method} ${path} failed: ${response.status} ${parsed.error ?? text}`);
    }
    return parsed.status as VisitStatus;
  }
}
