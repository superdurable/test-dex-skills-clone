import type { FieldworkRequest, Outcome } from "./domain.js";

type PanelStatus =
  | { status: "running" | "failed" | "stopped" }
  | { status: "completed"; response_count: number };

export class PanelService {
  constructor(private readonly baseUrl: URL) {}

  start(job: FieldworkRequest, reference: string, signal: AbortSignal) {
    return this.call("/panel/fieldwork", signal, "POST", {
      reference,
      fieldwork_number: job.fieldworkNumber,
      panel_id: job.panelId,
      questionnaire: job.questionnaire,
    });
  }

  status(number: string, signal: AbortSignal) {
    return this.call(`/panel/fieldwork/${encodeURIComponent(number)}`, signal);
  }

  stop(number: string, signal: AbortSignal) {
    return this.call(`/panel/fieldwork/${encodeURIComponent(number)}/stop`, signal, "POST");
  }

  private async call(path: string, signal: AbortSignal, method = "GET", body?: object): Promise<PanelStatus> {
    const url = new URL(this.baseUrl.href);
    url.pathname = url.pathname.replace(/\/$/, "") + path;
    const response = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Panel service ${method} returned HTTP ${response.status}`);
    }
    const value = await response.json() as Partial<PanelStatus> | null;
    switch (value?.status) {
      case "running":
      case "failed":
      case "stopped":
        return { status: value.status };
      case "completed":
        if (typeof value.response_count === "number" && Number.isSafeInteger(value.response_count) && value.response_count >= 0) {
          return { status: value.status, response_count: value.response_count };
        }
    }
    throw new Error("Panel service returned an invalid fieldwork status");
  }
}

export function panelOutcome(
  status: PanelStatus,
  reason: Extract<Outcome, { status: "stopped" }>["reason"] = "panel_stopped",
): Outcome | undefined {
  switch (status.status) {
    case "completed": return { status: "completed", responseCount: status.response_count };
    case "failed": return { status: "failed", reason: "panel_failure" };
    case "stopped": return { status: "stopped", reason };
  }
}
