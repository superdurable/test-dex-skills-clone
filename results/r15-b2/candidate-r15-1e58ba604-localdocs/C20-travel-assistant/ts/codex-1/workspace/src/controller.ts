import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { status } from "@grpc/grpc-js";
import {
  type Client, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, InitialAttribute,
  LongPollTimeoutError, RequestTimeoutError, RpcLockConflictError,
} from "@superdurable/dex";
import type { HistoryPage, TranscriptArchive } from "./archive.js";
import { initialConversation, maxMessageBytes } from "./domain.js";
import { conversation, drafts, type TravelConversation } from "./flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function flowIdFor(employee: string): string {
  return "travel-" + createHash("sha256").update(employee).digest("hex");
}

function send(response: ServerResponse, code: number, body: unknown): void {
  response.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer: Buffer = chunk;
    bytes += buffer.length;
    if (bytes > 32_768) {
      request.resume();
      throw new HttpError(413, "request_body_too_large");
    }
    chunks.push(buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_body");
  return body as Record<string, unknown>;
}

function integerParam(raw: string | null, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new HttpError(400, "invalid_pagination_parameter");
  }
  return value;
}

function employeeFrom(path: string): string {
  let employee: string;
  try {
    employee = decodeURIComponent(path);
  } catch {
    throw new HttpError(400, "invalid_employee");
  }
  if (!/^[\w.@+-]{1,128}$/.test(employee)) throw new HttpError(400, "invalid_employee");
  return employee;
}

function requestIdFor(request: IncomingMessage, action: string): string {
  const id = request.headers["idempotency-key"];
  if (id !== undefined && (typeof id !== "string" || !/^[\x21-\x7e]{1,128}$/.test(id))) {
    throw new HttpError(400, "invalid_idempotency_key");
  }
  return action + ":" + (id ?? randomUUID());
}

function retryable(error: unknown): boolean {
  return error instanceof RpcLockConflictError || error instanceof RequestTimeoutError ||
    (error instanceof DexServiceError && [status.UNAVAILABLE, status.DEADLINE_EXCEEDED].includes(error.code));
}

async function retryWrite<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === 5 || !retryable(error)) throw error;
      await delay(15 * 2 ** attempt + Math.random() * 15);
    }
  }
}

export class TravelController {
  constructor(
    private readonly client: Client,
    private readonly flow: TravelConversation,
    private readonly archive: TranscriptArchive,
    private readonly ready: () => boolean,
  ) {}

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "GET" && url.pathname === "/health") {
        const ready = this.ready();
        return send(response, ready ? 200 : 503, { ready });
      }
      const match = /^\/employees\/([^/]+)\/conversation(?:\/([^/]+))?$/.exec(url.pathname);
      if (!match?.[1]) throw new HttpError(404, "route_not_found");
      const employee = employeeFrom(match[1]);
      const flowId = flowIdFor(employee);
      const action = match[2] ?? "conversation";

      if (request.method === "PUT" && action === "conversation") {
        const runId = await retryWrite(() => this.client.startFlow(this.flow, flowId, undefined, {
          idReusePolicy: IdReusePolicy.DISALLOW,
          ignoreAlreadyStarted: true,
          requestId: "start-travel-conversation",
          attributes: [InitialAttribute.of(conversation, initialConversation(employee))],
        }));
        return send(response, 200, { employee, flowId, runId });
      }

      if (request.method === "GET") {
        if (action === "conversation") return send(response, 200, await this.snapshot(flowId));
        if (action === "history") return send(response, 200, await this.history(flowId, url.searchParams));
        if (action === "drafts") return send(response, 200, await this.draft(flowId, url.searchParams.get("cursor")));
      }

      if (request.method === "POST" && ["messages", "approval", "stop", "model"].includes(action)) {
        const body = await readBody(request);
        const options = { requestId: requestIdFor(request, action) };
        if (action === "messages") {
          const text = body.text;
          if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > maxMessageBytes) {
            throw new HttpError(400, "invalid_message_text");
          }
          const result = await retryWrite(() => this.client.invokeRPCWithOptions(
            this.flow.sendMessage, flowId, { text }, options,
          ));
          return send(response, result.accepted ? 202 : 429, result);
        }

        if (action === "model") {
          const model = body.model;
          if (model !== "fast" && model !== "careful") throw new HttpError(400, "invalid_model");
          const result = await retryWrite(() => this.client.invokeRPCWithOptions(
            this.flow.setModel, flowId, { model }, options,
          ));
          return send(response, 200, result);
        }

        if (action === "approval") {
          const { requestId, approve } = body;
          if (typeof requestId !== "string" || !/^travel-[a-f0-9]{64}$/.test(requestId) || typeof approve !== "boolean") {
            throw new HttpError(400, "invalid_approval");
          }
          const result = await retryWrite(() => this.client.invokeRPCWithOptions(
            this.flow.decideApproval, flowId, { requestId, approve }, options,
          ));
          return send(response, result.accepted ? 200 : 409, result);
        }

        const turnId = body.turnId;
        if (typeof turnId !== "string" || !/^[1-9]\d{0,15}$/.test(turnId)) {
          throw new HttpError(400, "invalid_turn_id");
        }
        const result = await retryWrite(() => this.client.invokeRPCWithOptions(
          this.flow.stopAnswer, flowId, { turnId }, options,
        ));
        return send(response, result.accepted ? 200 : 409, result);
      }

      throw new HttpError(404, "route_not_found");
    } catch (error) {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError || error instanceof FlowNotActiveOrNotFoundError) {
        return send(response, 404, { error: "conversation_not_available" });
      }
      if (error instanceof FlowAlreadyStartedError || error instanceof FlowClosingError) {
        return send(response, 409, { error: "conversation_not_available" });
      }
      if (retryable(error)) return send(response, 503, { error: "temporarily_unavailable" });
      if (error instanceof DexServiceError && error.code === status.INVALID_ARGUMENT) {
        return send(response, 400, { error: "invalid_request" });
      }
      console.error(error);
      send(response, 500, { error: "internal_error" });
    }
  }

  private async read(flowId: string) {
    const [state] = await this.client.getAttributes(flowId, conversation);
    if (!state) throw new HttpError(404, "conversation_not_found");
    return state;
  }

  private async snapshot(flowId: string) {
    const state = await this.read(flowId);
    const active = state.active;
    return {
      employee: state.employee,
      model: state.model,
      phase: state.phase,
      queued: state.queue,
      activeTurn: active ? {
        turnId: active.turnId,
        model: active.model,
        phase: active.phase,
        draftSegment: active.phase === "writing" ? (active.outcome ? "after_tool" : "initial") : null,
      } : null,
      pendingApproval: active?.phase === "approval" && active.tool ? {
        turnId: active.turnId,
        requestId: active.tool.requestId,
        tool: active.tool.name,
        arguments: active.tool.args,
        draft: active.draft,
      } : null,
      historyThrough: state.nextSeq - 1,
    };
  }

  private async history(flowId: string, params: URLSearchParams): Promise<HistoryPage> {
    const limit = integerParam(params.get("limit"), 30, 100);
    const before = integerParam(params.get("before"), Number.MAX_SAFE_INTEGER);
    const state = await this.read(flowId);
    const entries = state.recent.filter((entry) => entry.seq < before).slice(-limit).reverse();
    if (entries.length < limit) {
      entries.push(...this.archive.read(flowId, Math.min(before - 1, state.archivedThrough), limit - entries.length));
    }
    const oldest = entries.at(-1)?.seq;
    return { entries, nextBefore: oldest && oldest > 1 ? oldest : null };
  }

  private async draft(flowId: string, cursor: string | null) {
    if (cursor && cursor.length > 4096) throw new HttpError(400, "invalid_cursor");
    await this.read(flowId);
    try {
      const message = cursor === null
        ? (await this.client.listStreamMessages(flowId, drafts, 1, "")).messages[0]
        : await this.client.readStream(flowId, drafts, cursor, 1000);
      const { active } = await this.read(flowId);
      const segment = active?.outcome ? "after_tool" : "initial";
      const update = message?.value;
      const currentDraft = active?.phase === "writing" && update?.turnId === active.turnId
        && update.segment === segment;
      return { cursor: message?.resumeToken ?? cursor ?? "", update: currentDraft ? update : null };
    } catch (error) {
      if (error instanceof LongPollTimeoutError || error instanceof RequestTimeoutError) {
        return { cursor: cursor ?? "", update: null };
      }
      throw error;
    }
  }
}
