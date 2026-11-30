import type { ToolCall } from "./types.js";

export function baseUrl(): string {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
}

export const TOOLS = [
  fn("search_flights", "Search flights", { origin: "string", destination: "string", date: "string" }),
  fn("read_travel_policy", "Read the travel policy", { topic: "string" }),
  fn("book_flight", "Book a flight (charges the company card)", { flight_number: "string", date: "string" }),
  fn("cancel_booking", "Cancel a booking (credits the company card)", { booking_number: "string" }),
];
function fn(name: string, description: string, props: Record<string, string>) {
  return {
    type: "function",
    function: {
      name, description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(Object.entries(props).map(([k, t]) => [k, { type: t }])),
        required: Object.keys(props),
      },
    },
  };
}
export const WRITE_TOOLS = new Set(["book_flight", "cancel_booking"]);
export const READ_TOOLS = new Set(["search_flights", "read_travel_policy"]);

export interface ChatMessage {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}
export interface ModelReply { content: string; toolCall?: ToolCall }

/** Streams one chat completion; onDelta is called for each text piece. */
export async function chat(
  model: string, messages: ChatMessage[], signal: AbortSignal, onDelta?: (d: string) => void,
): Promise<ModelReply> {
  const res = await fetch(`${baseUrl()}/llm/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, tools: TOOLS, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`llm ${res.status}: ${await res.text()}`);
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  const calls = new Map<number, { id: string; name: string; args: string }>();
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const choice = JSON.parse(data).choices?.[0];
    const delta = choice?.delta ?? choice?.message ?? {};
    if (typeof delta.content === "string" && delta.content) { content += delta.content; onDelta?.(delta.content); }
    for (const tc of delta.tool_calls ?? []) {
      const i = tc.index ?? 0;
      const cur = calls.get(i) ?? { id: "", name: "", args: "" };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.args += tc.function.arguments;
      calls.set(i, cur);
    }
  };
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(part, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, nl).trim()); buf = buf.slice(nl + 1); }
  }
  handle(buf.trim());
  const first = [...calls.entries()].sort((a, b) => a[0] - b[0])[0]?.[1];
  return first?.name
    ? { content, toolCall: { id: first.id || "call_0", name: first.name, arguments: first.args || "{}" } }
    : { content };
}

async function getJson(path: string, params: Record<string, string>, signal: AbortSignal): Promise<string> {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(`${baseUrl()}${path}?${qs}`, { signal });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} ${res.status}: ${text}`);
  return text;
}

export function runReadTool(name: string, rawArgs: string, signal: AbortSignal): Promise<string> {
  const a = safeArgs(rawArgs);
  if (name === "search_flights") {
    return getJson("/flights/search", clean({ origin: a.origin, destination: a.destination, date: a.date }), signal);
  }
  return getJson("/travel-policy", clean({ topic: a.topic }), signal);
}

export class PermanentToolError extends Error {}

/** Calls the booking service with a caller-chosen reference. Safe to repeat. */
export async function runWriteTool(
  name: string, rawArgs: string, reference: string, requestId: string, employee: string, signal: AbortSignal,
): Promise<string> {
  const a = safeArgs(rawArgs);
  const [path, body] = name === "book_flight"
    ? ["/booking/bookings", { reference, request_id: requestId, employee, flight_number: a.flight_number, date: a.date }]
    : ["/booking/cancellations", { reference, request_id: requestId, employee, booking_number: a.booking_number }];
  const res = await fetch(`${baseUrl()}${path}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal,
  });
  const text = await res.text();
  if (res.ok) return text;
  if (res.status >= 400 && res.status < 500) throw new PermanentToolError(`${res.status}: ${text}`);
  throw new Error(`booking ${res.status}: ${text}`); // 5xx incl. 504 timeout-after-apply: retry with same reference
}

function safeArgs(raw: string): Record<string, string> {
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function clean(o: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v != null && v !== "").map(([k, v]) => [k, String(v)]));
}
