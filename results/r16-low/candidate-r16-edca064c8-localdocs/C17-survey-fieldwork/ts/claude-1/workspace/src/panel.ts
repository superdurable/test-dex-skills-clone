// HTTP client for the provided panel service (base URL from DEX_TEST_SERVICES_URL).
export type PanelStatus =
  | { readonly status: "running" }
  | { readonly status: "completed"; readonly responseCount: number }
  | { readonly status: "failed" }
  | { readonly status: "stopped" };

export interface StartRequest {
  readonly reference: string;
  readonly fieldworkNumber: string;
  readonly panelId: string;
  readonly questionnaire: string;
}

const CALL_TIMEOUT_MS = 15_000;

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/+$/, "");
}

async function call(method: "GET" | "POST", path: string, body: unknown, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const response = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await response.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // keep empty
  }
  if (!response.ok) {
    throw new Error(`panel service ${method} ${path} -> ${response.status}: ${json.error ?? text}`);
  }
  return json;
}

function toStatus(json: any): PanelStatus {
  switch (json.status) {
    case "running":
      return { status: "running" };
    case "completed":
      return { status: "completed", responseCount: Number(json.response_count ?? 0) };
    case "failed":
      return { status: "failed" };
    case "stopped":
      return { status: "stopped" };
    default:
      throw new Error(`unexpected panel status ${JSON.stringify(json)}`);
  }
}

export const panel = {
  async start(request: StartRequest, signal?: AbortSignal): Promise<PanelStatus> {
    const json = await call(
      "POST",
      "/panel/fieldwork",
      {
        reference: request.reference,
        fieldwork_number: request.fieldworkNumber,
        panel_id: request.panelId,
        questionnaire: request.questionnaire,
      },
      signal,
    );
    return toStatus(json);
  },
  async status(fieldworkNumber: string, signal?: AbortSignal): Promise<PanelStatus> {
    return toStatus(await call("GET", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}`, undefined, signal));
  },
  async stop(fieldworkNumber: string, signal?: AbortSignal): Promise<PanelStatus> {
    return toStatus(await call("POST", `/panel/fieldwork/${encodeURIComponent(fieldworkNumber)}/stop`, {}, signal));
  },
};
