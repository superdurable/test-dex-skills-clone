import type { FieldworkOutcome, FieldworkRequest } from "./domain.js";

type PanelStatus = { status: "running" } | FieldworkOutcome;

export class PanelService {
  constructor(private readonly baseUrl: URL) {}

  async start(request: FieldworkRequest, reference: string, signal: AbortSignal): Promise<PanelStatus> {
    const response = await this.call("/panel/fieldwork", signal, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reference,
        fieldwork_number: request.fieldworkNumber,
        panel_id: request.panelId,
        questionnaire: request.questionnaire,
      }),
    });
    return this.readStatus(response);
  }

  async status(number: string, signal: AbortSignal): Promise<PanelStatus> {
    return this.readStatus(await this.call(this.path(number), signal));
  }

  async stop(number: string, signal: AbortSignal): Promise<PanelStatus> {
    const response = await this.call(`${this.path(number)}/stop`, signal, { method: "POST" });
    await response.arrayBuffer();
    // The stop response can omit the response count when fieldwork already finished.
    return this.status(number, signal);
  }

  private path(number: string): string {
    return `/panel/fieldwork/${encodeURIComponent(number)}`;
  }

  private async call(path: string, signal: AbortSignal, init?: RequestInit): Promise<Response> {
    const response = await fetch(new URL(path, this.baseUrl), {
      ...init,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Panel service returned HTTP ${response.status} for ${init?.method ?? "GET"} ${path}`);
    }
    return response;
  }

  private async readStatus(response: Response): Promise<PanelStatus> {
    const data: { status?: unknown; response_count?: unknown } = await response.json();
    switch (data.status) {
      case "running": return { status: "running" };
      case "failed": return { status: "failed", reason: "panel-service" };
      case "stopped": return { status: "stopped", reason: "panel-service" };
      case "completed":
        if (typeof data.response_count === "number" &&
            Number.isSafeInteger(data.response_count) && data.response_count >= 0) {
          return { status: "completed", responseCount: data.response_count };
        }
    }
    throw new Error(`Panel service returned an invalid status at ${response.url}`);
  }
}
