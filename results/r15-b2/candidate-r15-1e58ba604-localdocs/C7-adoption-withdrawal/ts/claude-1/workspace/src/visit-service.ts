/** Client for the provided home visit service (see SERVICES.md). */
export type VisitServiceStatus = "scheduled" | "pass" | "fail" | "cancelled";

export interface BookingRequest {
  readonly reference: string;
  readonly visitNumber: string;
  readonly applicationNumber?: string;
  readonly applicant?: string;
  readonly animal?: string;
}

export class VisitService {
  public constructor(private readonly baseUrl: string) {}

  /** Books a visit. The caller-chosen reference makes a repeated booking a no-op. */
  public async book(request: BookingRequest, signal?: AbortSignal): Promise<VisitServiceStatus> {
    const body = {
      reference: request.reference,
      visit_number: request.visitNumber,
      application_number: request.applicationNumber,
      applicant: request.applicant,
      animal: request.animal,
    };
    return this.call("POST", "/visits/home-visits", body, signal);
  }

  public async status(visitNumber: string, signal?: AbortSignal): Promise<VisitServiceStatus> {
    return this.call("GET", `/visits/home-visits/${encodeURIComponent(visitNumber)}`, undefined, signal);
  }

  /** Cancels a scheduled visit; idempotent, and a finished visit keeps its status. */
  public async cancel(visitNumber: string, signal?: AbortSignal): Promise<VisitServiceStatus> {
    return this.call("POST", `/visits/home-visits/${encodeURIComponent(visitNumber)}/cancellation`, {}, signal);
  }

  private async call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<VisitServiceStatus> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let json: { status?: string; error?: string } = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // keep empty
    }
    if (!response.ok) throw new Error(`visit service ${method} ${path} -> ${response.status} ${json.error ?? text}`);
    const status = json.status;
    if (status !== "scheduled" && status !== "pass" && status !== "fail" && status !== "cancelled") {
      throw new Error(`visit service ${method} ${path}: unexpected status ${String(status)}`);
    }
    return status;
  }
}
