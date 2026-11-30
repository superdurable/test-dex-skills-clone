// Thin HTTP client for the provided approval and spreadsheet services.
// No stand-ins: the base URL always comes from DEX_TEST_SERVICES_URL.

export class ServiceUnavailableError extends Error {}

export interface ServiceReply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) {
    throw new Error("DEX_TEST_SERVICES_URL is not set");
  }
  return url.replace(/\/+$/, "");
}

export async function postJson(path: string, payload: unknown, signal: AbortSignal): Promise<ServiceReply> {
  const response = await fetch(`${baseUrl()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { error: text };
  }
  return { status: response.status, body };
}

/** Returns the body of a 200 answer; any other answer throws so the Step's retry policy applies. */
export async function postOk(path: string, payload: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
  const reply = await postJson(path, payload, signal);
  if (reply.status === 200) {
    return reply.body;
  }
  const message = `${path} answered ${reply.status}: ${JSON.stringify(reply.body)}`;
  throw reply.status === 503 ? new ServiceUnavailableError(message) : new Error(message);
}
