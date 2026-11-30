export interface Application {
  applicationNumber: string;
  traveler: string;
  documents: string[];
}

export type CheckStatus = "received" | "in review" | "approved" | "refused";

export class VisaServices {
  private readonly baseUrl: URL;

  constructor(baseUrl: string) {
    this.baseUrl = new URL(baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  }

  private async request(
    path: string,
    signal: AbortSignal,
    body?: object,
    idempotencyKey?: string,
  ): Promise<Response> {
    return await fetch(new URL(path, this.baseUrl), {
      method: body ? "POST" : "GET",
      headers: {
        accept: "application/json",
        ...(body && { "content-type": "application/json" }),
        ...(idempotencyKey && { "idempotency-key": idempotencyKey }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
  }

  private async json(response: Response): Promise<Record<string, unknown>> {
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Visa service returned HTTP ${response.status}`);
    }
    return await response.json() as Record<string, unknown>;
  }

  async submit(application: Application, reference: string, signal: AbortSignal): Promise<string> {
    const result = await this.json(await this.request("portal/applications", signal, {
      reference,
      application_number: application.applicationNumber,
      traveler: application.traveler,
      documents: application.documents,
    }));
    if (typeof result.case_number !== "string" || !result.case_number) {
      throw new Error("Portal submission response is missing a case number");
    }
    return result.case_number;
  }

  async check(caseNumber: string, signal: AbortSignal): Promise<CheckStatus> {
    const result = await this.json(await this.request(
      `portal/cases/${encodeURIComponent(caseNumber)}/security-check`, signal,
    ));
    switch (result.status) {
      case "received":
      case "in review":
      case "approved":
      case "refused":
        return result.status;
      default:
        throw new Error("Portal returned an unknown security check status");
    }
  }

  async withdraw(caseNumber: string, signal: AbortSignal): Promise<void> {
    const result = await this.json(await this.request(
      `portal/cases/${encodeURIComponent(caseNumber)}/withdrawal`, signal, {}, `withdraw:${caseNumber}`,
    ));
    if (result.status !== "withdrawn") {
      throw new Error("Portal did not confirm withdrawal");
    }
  }

  async notify(
    audience: "staff" | "travelers",
    applicationNumber: string,
    message: string,
    signal: AbortSignal,
    reference: string,
    traveler?: string,
  ): Promise<void> {
    const result = await this.json(await this.request(`notifications/${audience}`, signal, {
      application_number: applicationNumber,
      message,
      ...(traveler !== undefined && { traveler }),
    }, reference));
    if (typeof result.notification_id !== "string" || !result.notification_id) {
      throw new Error("Notification service did not return a notification ID");
    }
  }
}
