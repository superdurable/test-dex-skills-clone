import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  Client, FlowNotActiveOrNotFoundError, FlowNotFoundError, InitialAttribute,
  LongPollTimeoutError, RpcLockConflictError,
} from "@superdurable/dex";
import { TranscriptArchive } from "./archive.js";
import { stableId, type Conversation } from "./domain.js";
import { TravelConversation, conversation, liveText } from "./travel-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function reply(response: ServerResponse, status: number, body?: unknown): void {
  response.setHeader("Cache-Control", "no-store");
  response.statusCode = status;
  if (body === undefined) {
    response.end();
    return;
  }
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 64 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Report malformed JSON and other unsupported input shapes consistently.
  }
  throw new HttpError(400, "Expected a JSON object");
}

function stringField(input: unknown, name: string, max: number): string {
  if (typeof input !== "string" || !input.trim() || input.length > max) {
    throw new HttpError(400, `${name} must be a nonempty string of at most ${max} characters`);
  }
  return input;
}

function numberParam(params: URLSearchParams, name: string, fallback: number, max: number): number {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return value;
}

function employeeId(raw: string): string {
  try {
    return stringField(decodeURIComponent(raw), "employee", 200);
  } catch (error) {
    if (error instanceof URIError) throw new HttpError(400, "Invalid employee encoding");
    throw error;
  }
}

async function withLockRetry<T>(invoke: () => Promise<T>): Promise<T> {
  // Older Dex servers can refuse a contended lock immediately.
  const delays = [15, 30, 60, 120, 240, 480];
  for (const ms of delays) {
    try {
      return await invoke();
    } catch (error) {
      if (!(error instanceof RpcLockConflictError)) throw error;
      await delay(ms);
    }
  }
  return invoke();
}

export function createController(client: Client, flow: TravelConversation, archive: TranscriptArchive) {
  async function readState(flowId: string): Promise<Conversation> {
    const [state] = await client.getAttributes(flowId, conversation);
    if (!state) throw new HttpError(404, "Conversation not found");
    return state;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    const [, prefix, rawEmployee, operation, extra] = url.pathname.split("/");
    if (prefix !== "conversations" || !rawEmployee || extra !== undefined) {
      throw new HttpError(404, "Unknown route");
    }
    const employee = employeeId(rawEmployee);
    const flowId = `travel-${stableId(employee)}`;

    if (!operation && request.method === "PUT") {
      const initial: Conversation = {
        employee, selectedModel: "fast", queue: [], recent: [], summary: "", archivedThrough: 0,
      };
      const runId = await client.startFlow(flow, flowId, undefined, {
        requestId: `start-${flowId}`, ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(conversation, initial)],
      });
      return reply(response, 200, { employee, flowId, runId });
    }

    if (!operation && request.method === "GET") {
      const state = await readState(flowId);
      const turn = state.active;
      return reply(response, 200, {
        selectedModel: state.selectedModel,
        queuedMessages: state.queue,
        historyThrough: state.archivedThrough + (turn?.entries.length ?? 0),
        active: turn ? {
          turnId: turn.id, model: turn.model, generation: turn.generation,
          phase: turn.phase, stopped: turn.stopped,
        } : null,
        pendingApproval: turn?.phase === "approval" && !turn.stopped
          && !turn.approval?.decision ? turn.approval : null,
        financialAction: turn?.phase === "financial" ? turn.approval : null,
      });
    }

    if (operation === "history" && request.method === "GET") {
      const before = numberParam(url.searchParams, "before", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
      const limit = numberParam(url.searchParams, "limit", 50, 100);
      const state = await readState(flowId);
      const current = (state.active?.entries ?? []).filter((entry) => entry.sequence < before).reverse();
      const entries = current.slice(0, limit + 1);
      if (entries.length <= limit) {
        entries.push(...archive.page(flowId, before, state.archivedThrough, limit + 1 - entries.length));
      }
      const page = entries.slice(0, limit).reverse();
      return reply(response, 200, {
        entries: page, nextBefore: entries.length > limit ? page[0]?.sequence : null,
      });
    }

    if (operation === "live" && request.method === "GET") {
      const after = url.searchParams.get("after") ?? "";
      if (after.length > 4_096) throw new HttpError(400, "Invalid stream cursor");
      try {
        const event = await client.readStream(flowId, liveText, after, 10_000);
        return reply(response, 200, { ...event.value, nextAfter: event.resumeToken });
      } catch (error) {
        if (error instanceof LongPollTimeoutError) return reply(response, 204);
        throw error;
      }
    }

    if (operation === "messages" && request.method === "POST") {
      const body = await jsonBody(request);
      const text = stringField(body.text, "text", 8_000);
      const key = request.headers["idempotency-key"];
      const messageId = key === undefined
        ? randomUUID() : stableId(flowId, stringField(key, "Idempotency-Key", 200), text);
      const result = await withLockRetry(() => client.invokeRPCWithOptions(
        flow.sendMessage, flowId, { id: messageId, text }, { requestId: `message-${messageId}` },
      ));
      if (!result.accepted) throw new HttpError(429, "Message queue is full");
      return reply(response, 202, { messageId });
    }

    if (operation === "model" && request.method === "PUT") {
      const { model } = await jsonBody(request);
      if (model !== "fast" && model !== "careful") throw new HttpError(400, "Invalid model");
      return reply(response, 200, await withLockRetry(() => client.invokeRPC(flow.setModel, flowId, { model })));
    }

    if (operation === "approval" && request.method === "POST") {
      const body = await jsonBody(request);
      const approvalId = stringField(body.approvalId, "approvalId", 128);
      const { decision } = body;
      if (decision !== "approve" && decision !== "decline") throw new HttpError(400, "Invalid approval decision");
      const result = await withLockRetry(() => client.invokeRPC(flow.decideApproval, flowId, { approvalId, decision }));
      if (!result.accepted) throw new HttpError(409, "That request is no longer awaiting approval");
      return reply(response, 200, result);
    }

    if (operation === "stop" && request.method === "POST") {
      const { turnId } = await jsonBody(request);
      const key = { turnId: stringField(turnId, "turnId", 128) };
      const result = await withLockRetry(() => client.invokeRPC(flow.stopAnswer, flowId, key));
      return reply(response, 200, result);
    }

    throw new HttpError(404, "Unknown route");
  }

  return createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (error instanceof HttpError) return reply(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return reply(response, 404, { error: "Conversation not found or inactive" });
      }
      if (error instanceof RpcLockConflictError) {
        return reply(response, 503, { error: "Conversation busy. Retry the request." });
      }
      console.error(error);
      return reply(response, 500, { error: "The controller could not complete the request" });
    });
  });
}
