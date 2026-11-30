// HTTP client for the provided panel service (base URL from DEX_TEST_SERVICES_URL).
export type PanelState = "running" | "completed" | "failed" | "stopped";
export interface PanelStatus {
  readonly status: PanelState;
  readonly responseCount?: number;
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

async function call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(baseUrl() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* keep empty */ }
  if (!response.ok) throw new Error(`panel service ${method} ${path} -> ${response.status}: ${text.slice(0, 200)}`);
  return json;
}

function toStatus(json: any): PanelStatus {
  const status = json?.status;
  if (status !== "running" && status !== "completed" && status !== "failed" && status !== "stopped") {
    throw new Error(`unexpected panel status ${JSON.stringify(json)}`);
  }
  return { status, responseCount: typeof json.response_count === "number" ? json.response_count : undefined };
}

export const panel = {
  /** `reference` must be stable across retries of the same logical start. */
  async start(reference: string, fieldworkNumber: string, panelId: string, questionnaire: string, signal?: AbortSignal): Promise<PanelStatus> {
    return toStatus(await call("POST", "/panel/fieldwork", {
      reference, fieldwork_number: fieldworkNumber, panel_id: panelId, questionnaire,
    }, signal));
  },
  async status(fieldworkNumber: string, signal?: AbortSignal): Promise<PanelStatus> {
    return toStatus(await call("GET", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}`, undefined, signal));
  },
  async stop(fieldworkNumber: string, signal?: AbortSignal): Promise<PanelStatus> {
    return toStatus(await call("POST", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}/stop`, {}, signal));
  },
};
