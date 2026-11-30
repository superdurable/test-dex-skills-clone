import type { ModelName, ToolCall } from "./model.js";
import { TOOL_DEFINITIONS } from "./model.js";

function base(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface LlmResult {
  content: string;
  toolCall?: { name: string; arguments: string };
}

/** Streams one completion; calls onDelta for each text chunk. */
export async function chat(
  model: ModelName,
  messages: ChatMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
  withTools = true,
): Promise<LlmResult> {
  const response = await fetch(`${base()}/llm/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, stream: true, ...(withTools ? { tools: TOOL_DEFINITIONS } : {}) }),
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`llm ${response.status}`);
  let content = "";
  const calls = new Map<number, { name: string; arguments: string }>();
  const decoder = new TextDecoder();
  let buffer = "";
  const handle = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const choice = JSON.parse(data).choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (!delta) return;
    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const [i, tc] of (delta.tool_calls ?? []).entries()) {
      const index = typeof tc.index === "number" ? tc.index : i;
      const cur = calls.get(index) ?? { name: "", arguments: "" };
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      calls.set(index, cur);
    }
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      handle(buffer.slice(0, nl).trim());
      buffer = buffer.slice(nl + 1);
    }
  }
  handle(buffer.trim());
  const first = [...calls.entries()].sort((a, b) => a[0] - b[0])[0]?.[1];
  return { content, ...(first && first.name ? { toolCall: first } : {}) };
}

export function toToolCall(call: { id: string; name: string; arguments: string }): ToolCall {
  return call;
}

async function getJson(path: string, params: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const url = new URL(base() + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  const response = await fetch(url, { signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} ${response.status}`);
  return body;
}

export const searchFlights = (a: Record<string, string>, signal: AbortSignal) =>
  getJson("/flights/search", { origin: a.origin ?? "", destination: a.destination ?? "", ...(a.date ? { date: a.date } : {}) }, signal);

export const readPolicy = (a: Record<string, string>, signal: AbortSignal) =>
  getJson("/travel-policy", a.topic ? { topic: a.topic } : {}, signal);

export type MutationResult =
  | { ok: true; body: unknown }
  | { ok: false; permanent: true; status: number; body: unknown };

/**
 * POST with a caller-chosen reference. Repeats are one request at the service.
 * Throws on a timeout / 5xx / network error (outcome unknown -> caller retries with the same reference).
 */
export async function mutate(
  path: "/booking/bookings" | "/booking/cancellations",
  body: Record<string, unknown>,
  signal: AbortSignal,
): Promise<MutationResult> {
  const response = await fetch(base() + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  const parsed = await response.json().catch(() => ({}));
  if (response.ok) return { ok: true, body: parsed };
  if (response.status >= 500 || response.status === 429 || response.status === 408) {
    throw new Error(`${path} ${response.status}`);
  }
  return { ok: false, permanent: true, status: response.status, body: parsed };
}
