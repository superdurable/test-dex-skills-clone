import type { ModelName, ToolCall } from "./types.js";

export const servicesUrl = (): string => {
  const url = process.env.DEX_TEST_SERVICES_URL;
  if (!url) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return url.replace(/\/$/, "");
};

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

const fn = (name: string, properties: Record<string, string>) => ({
  type: "function",
  function: {
    name,
    description: name,
    parameters: { type: "object", properties: Object.fromEntries(Object.entries(properties).map(([k, t]) => [k, { type: t }])), required: Object.keys(properties) },
  },
});
export const TOOLS = [
  fn("search_flights", { origin: "string", destination: "string", date: "string" }),
  fn("read_travel_policy", { topic: "string" }),
  fn("book_flight", { flight_number: "string", date: "string" }),
  fn("cancel_booking", { booking_number: "string" }),
];

export interface ModelResult {
  readonly content: string;
  readonly toolCall?: ToolCall;
}

/** Streaming chat completion; `onDelta` gets each text fragment. */
export async function chat(
  model: ModelName | string,
  messages: ChatMessage[],
  signal: AbortSignal,
  onDelta: (text: string) => void,
  tools: boolean,
): Promise<ModelResult> {
  const response = await fetch(`${servicesUrl()}/llm/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages, stream: true, ...(tools ? { tools: TOOLS } : {}) }),
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`model call failed: HTTP ${response.status}`);
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let call: { id: string; name: string; args: string } | undefined;
  const handle = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const delta = JSON.parse(data).choices?.[0]?.delta ?? {};
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      onDelta(delta.content);
    }
    for (const t of delta.tool_calls ?? []) {
      call ??= { id: "", name: "", args: "" };
      if (t.id) call.id = t.id;
      if (t.function?.name) call.name += t.function.name;
      if (t.function?.arguments) call.args += t.function.arguments;
    }
  };
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      handle(buffer.slice(0, index).trim());
      buffer = buffer.slice(index + 1);
    }
  }
  handle(buffer.trim());
  return { content, toolCall: call && call.name ? { id: call.id || "call", name: call.name, args: call.args || "{}" } : undefined };
}

export class ServiceError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
  /** A definite answer from the service: repeating the same request cannot change it. */
  get definite(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

async function call(method: "GET" | "POST", path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  const response = await fetch(`${servicesUrl()}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  const text = await response.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
  if (!response.ok) throw new ServiceError(response.status, `HTTP ${response.status}: ${(parsed as { error?: string }).error ?? text}`);
  return parsed;
}

const qs = (o: Record<string, unknown>) =>
  new URLSearchParams(Object.entries(o).filter(([, v]) => typeof v === "string" && v).map(([k, v]) => [k, String(v)])).toString();

export const searchFlights = (a: Record<string, unknown>, s: AbortSignal) => call("GET", `/flights/search?${qs(a)}`, s);
export const readPolicy = (a: Record<string, unknown>, s: AbortSignal) => call("GET", `/travel-policy?${qs(a)}`, s);
export const bookFlight = (reference: string, employee: string, a: Record<string, unknown>, s: AbortSignal) =>
  call("POST", "/booking/bookings", s, { reference, request_id: reference, employee, flight_number: a.flight_number, date: a.date });
export const cancelBooking = (reference: string, employee: string, a: Record<string, unknown>, s: AbortSignal) =>
  call("POST", "/booking/cancellations", s, { reference, request_id: reference, employee, booking_number: a.booking_number });
