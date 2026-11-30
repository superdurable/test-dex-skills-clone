import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import {
  AttributeMatch, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowTimeoutPolicy,
  IdReusePolicy, InitialAttribute, RequestTimeoutError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import type { Application } from "./services.js";
import {
  applicationDetails, applicationState, isFinished, stateRevision, visaTiming,
} from "./visa-flow.js";
import type { VisaApplicationFlow, VisaState } from "./visa-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function flowIdFor(applicationNumber: string): string {
  return `visa-${digest(applicationNumber)}`;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024) {
    throw new HttpError(400, `${field} must be a nonempty string of at most 1024 characters`);
  }
  return value.trim();
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 1 MiB");
    }
    parts.push(buffer);
  }

  let input: unknown;
  try {
    input = JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new HttpError(400, "Request body must be a JSON object");
  }
  return input as Record<string, unknown>;
}

function parseApplication(body: Record<string, unknown>): Application {
  const documents = body.documents ?? [];
  if (!Array.isArray(documents) || documents.some(document => typeof document !== "string")) {
    throw new HttpError(400, "documents must be an array of strings");
  }
  return {
    applicationNumber: requiredText(body.applicationNumber, "applicationNumber"),
    traveler: requiredText(body.traveler, "traveler"),
    documents,
  };
}

function json(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readState(client: Client, flowId: string): Promise<{ current: VisaState; revision: number }> {
  const [current, revision] = await client.getAttributes(flowId, applicationState, stateRevision);
  if (!current || revision === undefined) throw new HttpError(404, "Application not found");
  return { current, revision };
}

function emitState(response: ServerResponse, current: VisaState, revision: number): void {
  response.write(`id: ${revision}\nevent: state\ndata: ${JSON.stringify(current)}\n\n`);
}

async function streamState(client: Client, flowId: string, response: ServerResponse): Promise<void> {
  let { current, revision } = await readState(client, flowId);
  if (response.destroyed) return;
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-store",
    "X-Accel-Buffering": "no",
  });
  emitState(response, current, revision);

  while (!response.destroyed) {
    if (isFinished(current.status) || (current.status === "expired" && current.travelerNotified)) break;
    let closing = false;
    try {
      await client.waitForAttributeMatch(flowId, stateRevision, AttributeMatch.greaterThan(revision), {
        requestTimeoutMs: 15_000,
      });
    } catch (error) {
      if (error instanceof RequestTimeoutError) {
        if (!response.destroyed) response.write(": keepalive\n\n");
        continue;
      }
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
      closing = true;
    }
    if (response.destroyed) return;
    const latest = await readState(client, flowId);
    if (response.destroyed) return;
    if (latest.revision !== revision) emitState(response, latest.current, latest.revision);
    ({ current, revision } = latest);
    if (closing) break;
  }

  if (!response.destroyed) response.end("event: end\ndata: {}\n\n");
}

export function createVisaController(
  client: Client,
  flow: VisaApplicationFlow,
  timing = visaTiming,
): Server {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const segments = new URL(request.url ?? "/", "http://localhost").pathname.split("/").slice(1);
    if (segments[0] !== "applications" || segments.length > 3) {
      throw new HttpError(404, "Route not found");
    }

    if (request.method === "POST" && segments.length === 1) {
      const application = parseApplication(await readBody(request));
      const flowId = flowIdFor(application.applicationNumber);
      const startedAt = Date.now();
      const runId = await client.startFlow(flow, flowId, undefined, {
        timeoutMs: timing.applicationTimeoutMs,
        timeoutPolicy: FlowTimeoutPolicy.HANDLER,
        timeoutHandlerOptions: { lockAttributes: [applicationState.lock()], durability: "sync" },
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: digest(JSON.stringify(application)),
        ignoreAlreadyStarted: true,
        configOverride: { stepDurability: "sync" },
        attributes: [
          InitialAttribute.of(applicationDetails, application),
          InitialAttribute.of(stateRevision, 0),
          InitialAttribute.of(applicationState, {
            applicationNumber: application.applicationNumber,
            status: "submitting",
            startedAt,
            expiresAt: startedAt + timing.applicationTimeoutMs,
          }),
        ],
      });
      json(response, 202, { applicationNumber: application.applicationNumber, flowId, runId });
      return;
    }

    let number: string;
    try {
      number = decodeURIComponent(segments[1] ?? "");
    } catch {
      throw new HttpError(400, "Invalid application number in URL");
    }
    if (!number) throw new HttpError(404, "Route not found");
    const flowId = flowIdFor(number);

    if (request.method === "GET" && segments.length === 2) {
      const { current } = await readState(client, flowId);
      json(response, 200, current);
      return;
    }
    if (request.method === "GET" && segments[2] === "events") {
      await streamState(client, flowId, response);
      return;
    }
    if (request.method === "POST" && segments[2] === "pickup") {
      const { slot: value } = await readBody(request);
      const slot = requiredText(value, "slot");
      let result: string;
      try {
        result = await client.invokeRPC(flow.selectPickup, flowId, slot);
      } catch (error) {
        if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
        const { current } = await readState(client, flowId);
        result = current.status === "completed" && current.pickupSlot === slot ? "recorded" : "pickup unavailable";
      }
      if (result === "pickup unavailable") throw new HttpError(409, "Pickup selection is unavailable");
      json(response, result === "recorded" ? 200 : 202, { selection: result });
      return;
    }

    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        console.error("State stream interrupted", error);
        response.destroy();
        return;
      }
      if (error instanceof HttpError) json(response, error.status, { error: error.message });
      else if (error instanceof FlowAlreadyStartedError) json(response, 409, { error: "Application number already exists" });
      else if (error instanceof FlowNotFoundError) json(response, 404, { error: "Application not found" });
      else {
        console.error("Visa controller request failed", error);
        json(response, error instanceof DexServiceError ? 503 : 500, {
          error: "Request outcome unavailable. Read application state or retry the same request.",
        });
      }
    });
  });
}
