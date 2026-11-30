// Thin HTTP client for the provided home visit service (see SERVICES.md). Not a stand-in.
export type VisitStatus = "scheduled" | "pass" | "fail" | "cancelled";

export interface BookRequest {
  readonly reference: string;
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

export class VisitService {
  public constructor(private readonly baseUrl: string) {}

  private async call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<{ status: string }> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`visit service ${method} ${path} -> ${response.status}: ${text}`);
    }
    return JSON.parse(text) as { status: string };
  }

  /** Idempotent: the reference makes a repeated booking book once. */
  public async book(request: BookRequest, signal?: AbortSignal): Promise<VisitStatus> {
    const result = await this.call("POST", "/visits/home-visits", {
      reference: request.reference,
      visit_number: request.visitNumber,
      application_number: request.applicationNumber,
      applicant: request.applicant,
      animal: request.animal,
    }, signal);
    return result.status as VisitStatus;
  }

  public async status(visitNumber: string, signal?: AbortSignal): Promise<VisitStatus> {
    const result = await this.call("GET", `/visits/home-visits/${encodeURIComponent(visitNumber)}`, undefined, signal);
    return result.status as VisitStatus;
  }

  /** Naturally idempotent: cancelling twice, or a finished visit, changes nothing. */
  public async cancel(visitNumber: string, signal?: AbortSignal): Promise<VisitStatus> {
    const result = await this.call("POST", `/visits/home-visits/${encodeURIComponent(visitNumber)}/cancellation`, {}, signal);
    return result.status as VisitStatus;
  }
}
