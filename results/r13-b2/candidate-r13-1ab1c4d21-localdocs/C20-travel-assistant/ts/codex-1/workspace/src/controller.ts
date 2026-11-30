import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  InitialAttribute, LongPollTimeoutError, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { employee, previews } from "./conversation.js";
import type { TravelConversation } from "./conversation.js";
import type { Transcript } from "./history.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function flowId(identity: string): string {
  return "travel-" + createHash("sha256").update(identity).digest("hex");
}

async function withLockRetry<T>(invoke: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 4_000;
  for (;;) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) throw error;
      await delay(15 + Math.random() * 60);
    }
  }
}

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Invalid JSON is reported below.
  }
  throw new HttpError(400, "Expected a JSON object.");
}

function integer(query: URLSearchParams, key: string, fallback: number, max: number): number {
  const raw = query.get(key);
  const number = raw === null ? fallback : Number(raw);
  if (!Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new HttpError(400, `Invalid ${key}.`);
  }
  return number;
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9._@-]{1,200}$/.test(value)) {
    throw new HttpError(400, `Invalid ${label}.`);
  }
  return value;
}

export function createController(client: Client, flow: TravelConversation, transcript: Transcript) {
  async function route(request: IncomingMessage): Promise<unknown> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const match = /^\/employees\/([^/]+)\/conversation(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match?.[1]) throw new HttpError(404, "Unknown endpoint.");
    let identity: string;
    try {
      identity = identifier(decodeURIComponent(match[1]), "employee ID");
    } catch {
      throw new HttpError(400, "Invalid employee ID.");
    }
    const id = flowId(identity);
    const action = match[2] ?? "";
    if (request.method === "POST" && action === "start") {
      try {
        const runId = await client.startFlow(flow, id, undefined, {
          requestId: "start-conversation", ignoreAlreadyStarted: true,
          attributes: [InitialAttribute.of(employee, { id: identity })],
          configOverride: { stepDurability: "sync" },
        });
        return { flowId: id, runId };
      } catch (error) {
        if (!(error instanceof FlowAlreadyStartedError)) throw error;
        const existing = await client.describeFlow(id);
        if (existing.status !== "running" || existing.flowType !== flow.getFlowType()) {
          throw new HttpError(409, "The employee conversation is unavailable.");
        }
        return { flowId: id, runId: existing.runId };
      }
    }
    if (request.method === "GET" && action === "") {
      const limit = integer(url.searchParams, "limit", 30, 100);
      const before = integer(url.searchParams, "before", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      const { archivedThrough, unarchived, ...state } = await client.invokeRPC(flow.readConversation, id);
      const activePage = unarchived.filter(row => row.sequence < before).reverse().slice(0, limit + 1);
      const needed = limit + 1 - activePage.length;
      const archived = needed > 0 ? transcript.page(id, archivedThrough, before, needed) : [];
      const olderVisible = Math.max(0, Math.min(archivedThrough, before - 1));
      if (archived.length !== Math.min(needed, olderVisible) ||
          archived.some((row, index) => row.sequence !== olderVisible - index)) {
        throw new HttpError(503, "The conversation archive is temporarily unavailable.");
      }
      const rows = [...activePage, ...archived];
      const messages = rows.slice(0, limit);
      const nextBefore = rows.length > limit ? messages.at(-1)?.sequence : null;
      return { ...state, messages, nextBefore };
    }
    if (request.method === "GET" && action === "live") {
      const token = url.searchParams.get("resumeToken") ?? "";
      const waitMs = Math.ceil(integer(url.searchParams, "waitMs", 10_000, 20_000) / 1_000) * 1_000;
      let update;
      try {
        update = url.searchParams.get("latest") === "1"
          ? (await client.listStreamMessages(id, previews, 1)).messages[0]
          : await client.readStream(id, previews, token, waitMs);
      } catch (error) {
        if (!(error instanceof LongPollTimeoutError)) throw error;
      }
      const { turn } = await client.invokeRPC(flow.readConversation, id);
      const preview = update?.value;
      const visible = preview && turn?.phase === "generating" && turn.id === preview.turnId && turn.round === preview.round;
      return { preview: visible ? preview : null, resumeToken: update?.resumeToken ?? token };
    }
    if (request.method !== "POST" || !["messages", "model", "approval", "stop"].includes(action)) {
      throw new HttpError(404, "Unknown endpoint.");
    }
    const input = await body(request);
    const key = request.headers["idempotency-key"];
    const options = { requestId: `${action}:${key === undefined ? randomUUID() : identifier(key, "idempotency key")}` };
    let result;
    switch (action) {
      case "messages": {
        const { text } = input;
        if (typeof text !== "string" || !text.trim() || text.length > 8_000) {
          throw new HttpError(400, "Message text must contain 1 to 8000 characters.");
        }
        result = await withLockRetry(() => client.invokeRPCWithOptions(flow.sendMessage, id, { text }, options));
        break;
      }
      case "model": {
        const { model } = input;
        if (model !== "fast" && model !== "careful") throw new HttpError(400, "Model must be fast or careful.");
        result = await withLockRetry(() => client.invokeRPCWithOptions(flow.setModel, id, { model }, options));
        break;
      }
      case "approval": {
        const requestId = identifier(input.requestId, "approval request ID");
        const { decision } = input;
        if (decision !== "approved" && decision !== "denied") {
          throw new HttpError(400, "Decision must be approved or denied.");
        }
        result = await withLockRetry(() => client.invokeRPCWithOptions(flow.decideApproval, id, { requestId, decision }, options));
        break;
      }
      case "stop": {
        const turnId = identifier(input.turnId, "turn ID");
        result = await withLockRetry(() => client.invokeRPCWithOptions(flow.stopAnswer, id, { turnId }, options));
        break;
      }
      default:
        throw new HttpError(404, "Unknown endpoint.");
    }
    if (!result.ok) throw new HttpError(409, result.reason);
    return result;
  }

  function send(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify(value));
  }

  return createServer(async (request, response) => {
    try {
      send(response, 200, await route(request));
    } catch (error) {
      if (error instanceof HttpError) send(response, error.status, { error: error.message });
      else if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        send(response, 404, { error: "Conversation is unavailable. Start the conversation first." });
      } else {
        console.error("Controller request failed", error);
        send(response, error instanceof DexServiceError ? 503 : 500, { error: "The conversation request failed." });
      }
    }
  });
}
