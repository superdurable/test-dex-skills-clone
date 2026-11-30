export interface VisaApplicationInput {
  application_number: string;
  traveler: string;
  documents: string[];
}

export type CheckStatus = "received" | "in review" | "approved" | "refused";

export class ServiceError extends Error {}

export class VisaServices {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl);
    if (!["http:", "https:"].includes(this.baseUrl.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS URL");
    }
  }

  async submit(application: VisaApplicationInput, reference: string, signal: AbortSignal) {
    const result = await this.request("/portal/applications", signal, { ...application, reference });
    if (typeof result.case_number !== "string" || !result.case_number) {
      throw new ServiceError("Submission response has no case number");
    }
    return result.case_number;
  }

  async check(caseNumber: string, signal: AbortSignal): Promise<CheckStatus> {
    const result = await this.request(this.casePath(caseNumber, "security-check"), signal);
    switch (result.status) {
      case "received":
      case "in review":
      case "approved":
      case "refused":
        return result.status;
      default:
        throw new ServiceError("Portal returned an unknown check status");
    }
  }

  async withdraw(caseNumber: string, key: string, signal: AbortSignal) {
    const result = await this.request(this.casePath(caseNumber, "withdrawal"), signal, {}, key);
    if (result.status !== "withdrawn") {
      throw new ServiceError("Portal did not confirm that the case was withdrawn");
    }
  }

  async notifyStaff(applicationNumber: string, message: string, key: string, signal: AbortSignal) {
    await this.notify("staff", { application_number: applicationNumber, message }, key, signal);
  }

  async notifyTraveler(application: VisaApplicationInput, message: string, key: string, signal: AbortSignal) {
    await this.notify("travelers", {
      application_number: application.application_number,
      traveler: application.traveler,
      message,
    }, key, signal);
  }

  private async notify(audience: "staff" | "travelers", body: object, key: string, signal: AbortSignal) {
    const result = await this.request(`/notifications/${audience}`, signal, body, key);
    if (typeof result.notification_id !== "string" || !result.notification_id) {
      throw new ServiceError("Notification service did not confirm delivery");
    }
  }

  private casePath(caseNumber: string, action: string) {
    return `/portal/cases/${encodeURIComponent(caseNumber)}/${action}`;
  }

  private async request(path: string, signal: AbortSignal, body?: object, key?: string) {
    try {
      const headers = new Headers({ Accept: "application/json" });
      if (body !== undefined) headers.set("Content-Type", "application/json");
      if (key !== undefined) headers.set("Idempotency-Key", key);
      const response = await fetch(new URL(path, this.baseUrl), {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      });
      const result: unknown = await response.json();
      if (!response.ok) throw new ServiceError(`${path} returned HTTP ${response.status}`);
      if (result === null || typeof result !== "object" || Array.isArray(result)) {
        throw new ServiceError(`${path} returned an invalid response`);
      }
      return result as Record<string, unknown>;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(`${path} request failed`, { cause: error });
    }
  }
}
