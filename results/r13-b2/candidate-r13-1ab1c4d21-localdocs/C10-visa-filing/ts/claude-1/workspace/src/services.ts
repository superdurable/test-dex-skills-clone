// HTTP clients for the provided consulate portal and notification services.
export class ServiceError extends Error {
  constructor(message: string, readonly httpStatus: number) {
    super(message);
  }
}

export class Services {
  constructor(private readonly baseUrl: string) {}

  static fromEnvironment(): Services {
    const url = process.env.DEX_TEST_SERVICES_URL;
    if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
    return new Services(url.replace(/\/$/, ""));
  }

  private async call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<any> {
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!response.ok) {
      throw new ServiceError(`${method} ${path}: ${response.status} ${parsed.error ?? text}`, response.status);
    }
    return parsed;
  }

  /** Idempotent: the portal treats repeated references as one submission. */
  async submitApplication(
    reference: string, applicationNumber: string, traveler: string, documents: readonly string[], signal?: AbortSignal,
  ): Promise<string> {
    const r = await this.call("POST", "/portal/applications",
      { reference, application_number: applicationNumber, traveler, documents }, signal);
    return r.case_number as string;
  }

  async checkStatus(caseNumber: string, signal?: AbortSignal): Promise<string> {
    const r = await this.call("GET", `/portal/cases/${encodeURIComponent(caseNumber)}/security-check`, undefined, signal);
    return r.status as string;
  }

  async withdraw(caseNumber: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", `/portal/cases/${encodeURIComponent(caseNumber)}/withdrawal`, {}, signal);
  }

  async notifyStaff(applicationNumber: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/notifications/staff", { application_number: applicationNumber, message }, signal);
  }

  async notifyTraveler(applicationNumber: string, traveler: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/notifications/travelers", { application_number: applicationNumber, traveler, message }, signal);
  }
}
