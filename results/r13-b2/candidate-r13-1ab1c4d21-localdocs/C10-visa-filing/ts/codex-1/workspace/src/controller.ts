import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AttributeMatch, DexServiceError, FlowAlreadyStartedError, FlowClosingError,
  FlowNotActiveOrNotFoundError, FlowNotFoundError, LongPollTimeoutError,
  RequestTimeoutError, RpcLockConflictError,
} from "@superdurable/dex";
import type { Client } from "@superdurable/dex";
import { applicationRevision, applicationState, isTerminal, visaStartOptions } from "./visa-application.js";
import type { PickupResult, VisaApplication } from "./visa-application.js";
import type { VisaApplicationInput } from "./services.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function flowId(applicationNumber: string): string {
  return `visa-${digest(applicationNumber)}`;
}

function nonemptyString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= maxLength;
}

function applicationInput(body: Record<string, unknown>): VisaApplicationInput {
  const { application_number, traveler, documents = [] } = body;
  if (!nonemptyString(application_number, 256) || !nonemptyString(traveler, 1024)) {
    throw new HttpError(400, "Supply a nonempty application_number and traveler");
  }
  if (!Array.isArray(documents) || !documents.every((value: unknown) => typeof value === "string")) {
    throw new HttpError(400, "documents must be an array of strings");
  }
  return { application_number, traveler, documents };
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "Expected application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 1024 * 1024) {
      request.resume();
      throw new HttpError(413, "Request body exceeds 1 MiB");
    }
    chunks.push(bytes);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function json(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}

export function createController(client: Client, flow: VisaApplication) {
  async function snapshot(id: string) {
    const [state, revision] = await client.getAttributes(id, applicationState, applicationRevision);
    if (state === undefined || revision === undefined) throw new HttpError(404, "Application not found");
    return { state, revision };
  }

  async function chooseSlot(id: string, slot: string): Promise<PickupResult> {
    try {
      return await client.invokeRPC(flow.choosePickupSlot, id, slot);
    } catch (error) {
      if (!(error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError)) throw error;
      const { state } = await snapshot(id);
      if (state.status === "completed") return state.pickup_slot === slot ? "accepted" : "already chosen";
      return "closed";
    }
  }

  async function watch(id: string, response: ServerResponse) {
    let latest = await snapshot(id);
    if (response.destroyed) return;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    const publish = () => response.write(
      `id: ${latest.revision}\nevent: application\ndata: ${JSON.stringify(latest.state)}\n\n`,
    );
    publish();
    while (!response.destroyed && !isTerminal(latest.state.status)) {
      let closed = false;
      try {
        await client.waitForAttributeMatch(id, applicationRevision, AttributeMatch.notEqualTo(latest.revision), {
          requestTimeoutMs: 15_000,
        });
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          closed = true;
        } else if (!(error instanceof RequestTimeoutError || error instanceof LongPollTimeoutError)) {
          throw error;
        }
      }
      if (response.destroyed) return;
      const next = await snapshot(id);
      if (next.revision !== latest.revision) {
        latest = next;
        publish();
      } else if (!closed) {
        response.write(": keep-alive\n\n");
      }
      if (closed) break;
    }
    if (!response.destroyed) response.end("event: end\ndata: {}\n\n");
  }

  async function route(request: IncomingMessage, response: ServerResponse) {
    const [pathname] = (request.url ?? "/").split("?", 1);
    if (request.method === "POST" && pathname === "/applications") {
      const input = applicationInput(await readJson(request));
      const id = flowId(input.application_number);
      await client.startFlow(flow, id, undefined, visaStartOptions(input, digest(JSON.stringify(input))));
      const { state } = await snapshot(id);
      json(response, 202, state);
      return;
    }

    const match = /^\/applications\/([^/]+)(?:\/(events|pickup-slot))?$/.exec(pathname);
    if (!match) throw new HttpError(404, "Route not found");
    let applicationNumber: string;
    try {
      applicationNumber = decodeURIComponent(match[1]);
    } catch {
      throw new HttpError(400, "Invalid application number");
    }
    const id = flowId(applicationNumber);
    if (request.method === "GET" && match[2] === undefined) {
      json(response, 200, (await snapshot(id)).state);
      return;
    }
    if (request.method === "GET" && match[2] === "events") {
      await watch(id, response);
      return;
    }
    if (request.method === "POST" && match[2] === "pickup-slot") {
      const { slot } = await readJson(request);
      if (!nonemptyString(slot, 256)) throw new HttpError(400, "Supply a nonempty slot identifier");
      const result = await chooseSlot(id, slot);
      if (result !== "accepted") throw new HttpError(409, `Pickup slot could not be recorded: ${result}`);
      json(response, 200, (await snapshot(id)).state);
      return;
    }
    response.setHeader("Allow", match[2] === "pickup-slot" ? "POST" : "GET");
    throw new HttpError(405, "Method not allowed");
  }

  return createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.end();
      } else if (error instanceof HttpError) {
        json(response, error.status, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        json(response, 404, { error: "Application not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        json(response, 409, { error: "This application number already has different application details" });
      } else if (error instanceof RpcLockConflictError) {
        response.setHeader("Retry-After", "1");
        json(response, 503, { error: "Application is busy. Retry the same request." });
      } else if (error instanceof DexServiceError) {
        console.error("Dex request failed:", error.operation, error.code);
        json(response, 503, { error: "Dex request could not be confirmed. Retry the same request." });
      } else {
        console.error("Controller request failed", error);
        json(response, 500, { error: "Internal server error" });
      }
    });
  });
}
