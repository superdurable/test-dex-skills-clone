// Thin HTTP client for the provided panel service.
export type PanelStatus = {
  fieldwork_number: string;
  status: "running" | "completed" | "failed" | "stopped";
  response_count?: number;
  panel_id?: string;
};

const CALL_TIMEOUT_MS = 15_000;

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

async function call(method: string, path: string, signal: AbortSignal, body?: unknown): Promise<PanelStatus> {
  const response = await fetch(baseUrl() + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`panel service ${method} ${path} -> ${response.status}: ${text}`);
  return JSON.parse(text) as PanelStatus;
}

export const panel = {
  start(signal: AbortSignal, reference: string, fieldworkNumber: string, panelId: string, questionnaire: string) {
    return call("POST", "/panel/fieldwork", signal, {
      reference,
      fieldwork_number: fieldworkNumber,
      panel_id: panelId,
      questionnaire,
    });
  },
  status(signal: AbortSignal, fieldworkNumber: string) {
    return call("GET", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}`, signal);
  },
  stop(signal: AbortSignal, fieldworkNumber: string) {
    return call("POST", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}/stop`, signal, {});
  },
};
