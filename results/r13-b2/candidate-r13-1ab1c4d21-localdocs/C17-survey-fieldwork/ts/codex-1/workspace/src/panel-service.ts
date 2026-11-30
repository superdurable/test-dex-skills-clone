export interface FieldworkInput {
  fieldworkNumber: string;
  panelId: string;
  questionnaire: string;
}

export type PanelStatus =
  | { status: "running" | "failed" | "stopped" }
  | { status: "completed"; responseCount: number };

export class PanelService {
  constructor(private readonly baseUrl: URL) {}

  async start(job: FieldworkInput, reference: string, signal: AbortSignal): Promise<void> {
    await this.request("panel/fieldwork", signal, {
      reference,
      fieldwork_number: job.fieldworkNumber,
      panel_id: job.panelId,
      questionnaire: job.questionnaire,
    });
  }

  status(number: string, signal: AbortSignal): Promise<PanelStatus> {
    return this.request(this.fieldworkPath(number), signal);
  }

  stop(number: string, signal: AbortSignal): Promise<PanelStatus> {
    return this.request(`${this.fieldworkPath(number)}/stop`, signal, {});
  }

  private fieldworkPath(number: string): string {
    return `panel/fieldwork/${encodeURIComponent(number).replaceAll("%3A", ":")}`;
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<PanelStatus> {
    const response = await fetch(new URL(path, this.baseUrl), {
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      throw new Error(`Panel service ${path} returned HTTP ${response.status}`);
    }
    const result = await response.json() as { status?: string; response_count?: number };
    switch (result.status) {
      case "running":
      case "failed":
      case "stopped":
        return { status: result.status };
      case "completed":
        if (typeof result.response_count === "number" &&
            Number.isSafeInteger(result.response_count) && result.response_count >= 0) {
          return { status: "completed", responseCount: result.response_count };
        }
    }
    throw new Error(`Panel service ${path} returned an invalid status response`);
  }
}
