// HTTP client for the provided consulate portal and notification services.
export interface ApplicationInput {
  readonly applicationNumber: string;
  readonly traveler: string;
  readonly documents: readonly string[];
}

export class Services {
  public constructor(private readonly baseUrl: string) {}

  private async call(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    if (!response.ok) {
      throw new Error(`${method} ${path} failed (${response.status}): ${json.error ?? text}`);
    }
    return json;
  }

  /** Idempotent: the portal treats the same reference as one submission. */
  public async submit(reference: string, input: ApplicationInput, signal?: AbortSignal): Promise<string> {
    const result = await this.call("POST", "/portal/applications", {
      reference,
      application_number: input.applicationNumber,
      traveler: input.traveler,
      documents: input.documents,
    }, signal);
    return String(result.case_number);
  }

  public async checkStatus(caseNumber: string, signal?: AbortSignal): Promise<string> {
    const result = await this.call("GET", `/portal/cases/${encodeURIComponent(caseNumber)}/security-check`, undefined, signal);
    return String(result.status);
  }

  public async withdraw(caseNumber: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", `/portal/cases/${encodeURIComponent(caseNumber)}/withdrawal`, {}, signal);
  }

  public async notifyStaff(applicationNumber: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/notifications/staff", { application_number: applicationNumber, message }, signal);
  }

  public async notifyTraveler(applicationNumber: string, traveler: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/notifications/travelers", { application_number: applicationNumber, traveler, message }, signal);
  }
}
