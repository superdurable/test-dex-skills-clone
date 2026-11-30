// HTTP client for the provided consulate portal and notification services.
export class Services {
  public constructor(private readonly baseUrl: string = requiredEnv("DEX_TEST_SERVICES_URL")) {}

  private async call<T>(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(this.baseUrl + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : {};
    if (!response.ok) {
      throw new Error(`${method} ${path} -> ${response.status}: ${parsed.error ?? text}`);
    }
    return parsed as T;
  }

  /** Idempotent on `reference`. Throws when the portal refuses. */
  public submit(
    req: { reference: string; application_number: string; traveler: string; documents: string[] },
    signal?: AbortSignal,
  ): Promise<{ case_number: string }> {
    return this.call("POST", "/portal/applications", req, signal);
  }

  public async checkStatus(caseNumber: string, signal?: AbortSignal): Promise<string> {
    const r = await this.call<{ status: string }>(
      "GET", `/portal/cases/${encodeURIComponent(caseNumber)}/security-check`, undefined, signal);
    return r.status;
  }

  public async withdraw(caseNumber: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", `/portal/cases/${encodeURIComponent(caseNumber)}/withdrawal`, {}, signal);
  }

  public async notifyStaff(applicationNumber: string, message: string, signal?: AbortSignal): Promise<void> {
    await this.call("POST", "/notifications/staff", { application_number: applicationNumber, message }, signal);
  }

  public async notifyTraveler(
    applicationNumber: string, traveler: string, message: string, signal?: AbortSignal,
  ): Promise<void> {
    await this.call("POST", "/notifications/travelers",
      { application_number: applicationNumber, traveler, message }, signal);
  }
}

export function requiredEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`environment variable ${name} is required`);
  return v;
}
