import { object } from "./domain.js";
import type { FieldworkInput, Outcome } from "./domain.js";

export type PanelStatus = { status: "running" | "stopped" } | Exclude<Outcome, { status: "stopped" }>;

export class PanelService {
  constructor(private readonly baseUrl: URL) {}

  start(input: FieldworkInput, runId: string, signal: AbortSignal) {
    return this.call("/panel/fieldwork", signal, "POST", {
      reference: `dex:${runId}`,
      fieldwork_number: input.fieldworkNumber,
      panel_id: input.panelId,
      questionnaire: input.questionnaire,
    });
  }

  status(fieldworkNumber: string, signal: AbortSignal) {
    return this.call(this.path(fieldworkNumber), signal);
  }

  stop(fieldworkNumber: string, signal: AbortSignal) {
    return this.call(`${this.path(fieldworkNumber)}/stop`, signal, "POST");
  }

  private path(fieldworkNumber: string): string {
    return `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}`;
  }

  private async call(path: string, signal: AbortSignal, method = "GET", body?: object): Promise<PanelStatus> {
    const response = await fetch(new URL(path, this.baseUrl), {
      method,
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const reply = object(await response.json());
    if (!response.ok) throw new Error(`Panel service ${method} failed with HTTP ${response.status}`);
    switch (reply.status) {
      case "running": return { status: "running" };
      case "stopped": return { status: "stopped" };
      case "failed": return { status: "failed" };
      case "completed": {
        const count = reply.response_count;
        if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
          return { status: "completed", responseCount: count };
        }
      }
    }
    throw new Error("Panel service returned an invalid fieldwork status");
  }
}
