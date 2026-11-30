import type { Application } from "./visa-flow.js";

export type CheckStatus = "received" | "in review" | "approved" | "refused";

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Expected an object");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} must be a nonempty string`);
  }
  return value;
}

export function parseApplication(value: unknown): Application {
  const data = object(value);
  const documents = data.documents === undefined ? [] : data.documents;
  if (!Array.isArray(documents) || documents.some((document) => typeof document !== "string")) {
    throw new TypeError("documents must be an array of strings");
  }
  return {
    applicationNumber: requiredString(data.applicationNumber, "applicationNumber"),
    traveler: requiredString(data.traveler, "traveler"),
    documents,
  };
}

export function parsePickup(value: unknown): string {
  return requiredString(object(value).slot, "slot");
}

export function parseCheckStatus(value: unknown): CheckStatus {
  if (value === "received" || value === "in review" || value === "approved" || value === "refused") {
    return value;
  }
  throw new TypeError("Unknown security check status");
}

export class VisaServices {
  private readonly base: URL;

  constructor(base: string) {
    this.base = new URL(base.endsWith("/") ? base : `${base}/`);
    if (!["http:", "https:"].includes(this.base.protocol)) {
      throw new Error("DEX_TEST_SERVICES_URL must be an HTTP URL");
    }
  }

  private async request(path: string, signal: AbortSignal, body?: object, key?: string): Promise<Record<string, unknown>> {
    const headers = new Headers({ Accept: "application/json" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (key !== undefined) headers.set("Idempotency-Key", key);

    const response = await fetch(new URL(path, this.base), {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${path.split("/")[0]} service returned HTTP ${response.status}`);
    }
    return object(await response.json());
  }

  async submit(application: Application, reference: string, signal: AbortSignal): Promise<string> {
    const result = await this.request("portal/applications", signal, {
      reference,
      application_number: application.applicationNumber,
      traveler: application.traveler,
      documents: application.documents,
    });
    return requiredString(result.case_number, "case_number");
  }

  async check(caseNumber: string, signal: AbortSignal): Promise<CheckStatus> {
    const result = await this.request(`portal/cases/${encodeURIComponent(caseNumber)}/security-check`, signal);
    return parseCheckStatus(result.status);
  }

  async withdraw(caseNumber: string, key: string, signal: AbortSignal): Promise<void> {
    const result = await this.request(`portal/cases/${encodeURIComponent(caseNumber)}/withdrawal`, signal, {}, key);
    if (result.status !== "withdrawn") throw new Error("Portal did not confirm withdrawal");
  }

  async notifyStaff(applicationNumber: string, message: string, key: string, signal: AbortSignal): Promise<void> {
    const result = await this.request("notifications/staff", signal, {
      application_number: applicationNumber,
      message,
    }, key);
    requiredString(result.notification_id, "notification_id");
  }

  async notifyTraveler(applicant: Pick<Application, "applicationNumber" | "traveler">, key: string, signal: AbortSignal): Promise<void> {
    const result = await this.request("notifications/travelers", signal, {
      application_number: applicant.applicationNumber,
      traveler: applicant.traveler,
      message: "Your visa application expired after 14 days.",
    }, key);
    requiredString(result.notification_id, "notification_id");
  }
}
