import type {
  Approval, ChatMessage, Model, Tool, ToolResult, WireToolCall,
} from "./domain.js";

const tools = [
  definition("search_flights", "Search for flights", ["origin", "destination"], ["date"]),
  definition("read_travel_policy", "Read company travel policy", [], ["topic"]),
  definition("book_flight", "Request approval to book a flight", ["flight_number"], ["date"]),
  definition("cancel_booking", "Request approval to cancel a booking", ["booking_number"], []),
];

function definition(name: string, description: string, required: string[], optional: string[]) {
  return {
    type: "function",
    function: {
      name, description, parameters: {
        type: "object", required, additionalProperties: false,
        properties: Object.fromEntries([...required, ...optional].map((key) => [key, { type: "string" }])),
      },
    },
  };
}

export class ServiceError extends Error {
  constructor(readonly status: number) {
    super(`Travel service returned HTTP ${status}`);
  }
}

export function parseTool(call: WireToolCall): Tool {
  const value: unknown = JSON.parse(call.function.arguments);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid tool arguments");
  const args = value as Record<string, unknown>;
  const spec = tools.find((tool) => tool.function.name === call.function.name);
  if (!spec) throw new Error("Unknown tool");
  const { required, properties } = spec.function.parameters;
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new Error("Missing tool argument");
  }
  for (const [key, argument] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key) || typeof argument !== "string"
      || !argument.trim() || argument.length > 256) throw new Error("Invalid tool argument");
  }
  return { name: call.function.name, args } as Tool;
}

export class TravelServices {
  private readonly base: string;

  constructor(base: string) {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid travel services URL");
    this.base = base.replace(/\/+$/, "");
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<Response> {
    const response = await fetch(this.base + path, {
      signal, redirect: "error",
      ...(body && {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ServiceError(response.status);
    }
    return response;
  }

  async *generate(model: Model, messages: ChatMessage[], signal: AbortSignal,
    allowTools: boolean): AsyncGenerator<
      { kind: "draft"; text: string } | { kind: "complete"; text: string; tool?: Tool }
    > {
    const response = await this.request("/llm/v1/chat/completions", signal, {
      model, messages, stream: true, ...(allowTools && { tools }),
    });
    if (!response.body) throw new Error("Missing model stream");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    let text = "";
    const calls = new Map<number, WireToolCall>();
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Model stream ended before completion");
        buffer += chunk.value;
        if (buffer.length > 256_000) throw new Error("Model stream event exceeded size limit");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trimEnd();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trimStart();
          if (data === "[DONE]") {
            if (calls.size > 1 || (calls.size && !allowTools)) throw new Error("Unexpected tool calls");
            const call = calls.values().next().value;
            yield { kind: "complete", text, tool: call ? parseTool(call) : undefined };
            return;
          }
          const delta = JSON.parse(data).choices?.[0]?.delta;
          if (typeof delta?.content === "string" && delta.content.length) {
            text += delta.content;
            if (text.length > 32_000) throw new Error("Model answer exceeded size limit");
            yield { kind: "draft", text };
          }
          for (const part of delta?.tool_calls ?? []) {
            const call = calls.get(part.index) ?? {
              id: "", type: "function", function: { name: "", arguments: "" },
            };
            call.id += part.id ?? "";
            call.function.name += part.function?.name ?? "";
            call.function.arguments += part.function?.arguments ?? "";
            if (call.function.arguments.length > 4_096) throw new Error("Tool request exceeded size limit");
            calls.set(part.index, call);
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async summarize(previous: string, evicted: object[], model: Model, signal: AbortSignal): Promise<string> {
    const response = await this.request("/llm/v1/chat/completions", signal, {
      model,
      messages: [
        { role: "system", content: "Preserve travel preferences, policy decisions and booking references. Keep the summary short." },
        { role: "user", content: `Summarize this earlier conversation.\n${JSON.stringify({ previous, evicted })}` },
      ],
    });
    const data = await response.json();
    const summary = data.choices?.[0]?.message?.content;
    if (typeof summary !== "string" || !summary.trim()) throw new Error("Missing model summary");
    return summary.slice(0, 8_000);
  }

  async read(tool: Tool, signal: AbortSignal): Promise<ToolResult> {
    if (tool.name !== "search_flights" && tool.name !== "read_travel_policy") {
      throw new Error("Expected a read-only tool");
    }
    const path = tool.name === "search_flights" ? "/flights/search" : "/travel-policy";
    const query = new URLSearchParams(Object.entries(tool.args) as [string, string][]);
    const response = await this.request(`${path}?${query}`, signal);
    return { status: "succeeded", data: await response.json() };
  }

  async executeFinancialAction(approval: Approval, employee: string, signal: AbortSignal): Promise<ToolResult> {
    if (approval.decision !== "approve") throw new Error("Financial action was not approved");
    const path = approval.name === "book_flight" ? "/booking/bookings" : "/booking/cancellations";
    const response = await this.request(path, signal, {
      ...approval.args, employee, reference: approval.reference, request_id: approval.id,
    });
    return { status: "succeeded", data: await response.json() };
  }
}
