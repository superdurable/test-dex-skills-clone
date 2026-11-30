// Thin client for the provided panel service (base URL from DEX_TEST_SERVICES_URL).
export type PanelStatus = {
  fieldwork_number: string;
  status: "running" | "completed" | "failed" | "stopped";
  response_count?: number;
};

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

async function call(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<PanelStatus> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`panel ${method} ${path} -> ${response.status}: ${text}`);
  return JSON.parse(text) as PanelStatus;
}

export const panel = {
  start(reference: string, fieldworkNumber: string, panelId: string, questionnaire: string, signal?: AbortSignal) {
    return call("POST", "/panel/fieldwork", {
      reference, fieldwork_number: fieldworkNumber, panel_id: panelId, questionnaire,
    }, signal);
  },
  status(fieldworkNumber: string, signal?: AbortSignal) {
    return call("GET", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}`, undefined, signal);
  },
  /** Stops; the stop answer may lack the response count of already-ended fieldwork, so re-read the status then. */
  async stop(fieldworkNumber: string, signal?: AbortSignal) {
    const answer = await call("POST", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}/stop`, {}, signal);
    if (answer.status === "completed" && answer.response_count === undefined) return panel.status(fieldworkNumber, signal);
    return answer;
  },
};
