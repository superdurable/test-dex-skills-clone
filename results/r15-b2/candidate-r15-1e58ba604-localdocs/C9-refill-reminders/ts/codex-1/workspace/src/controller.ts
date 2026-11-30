import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError,
  FlowAlreadyStartedError,
  FlowClosingError,
  FlowNotActiveOrNotFoundError,
  FlowNotFoundError,
  IdReusePolicy,
  RpcLockConflictError,
  type Client,
} from "@superdurable/dex";
import { decodeFill, ending, progress, type Ending, type PrescriptionReminderFlow } from "./reminder-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readFill(request: IncomingMessage) {
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 16_384) throw new HttpError(413, "Request body exceeds 16 KiB");
    buffers.push(chunk);
  }

  try {
    return decodeFill(JSON.parse(Buffer.concat(buffers).toString("utf8")));
  } catch (error) {
    throw new HttpError(400, error instanceof TypeError ? error.message : "Expected a JSON object");
  }
}

async function stopReminders(
  client: Client,
  flow: PrescriptionReminderFlow,
  flowId: string,
  reason: Ending["reason"],
): Promise<Ending> {
  // Two simultaneous requests can contend for the stop-reason lock.
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.invokeRPC(flow.endReminders, flowId, reason);
    } catch (error) {
      if (error instanceof RpcLockConflictError && attempt < 5) {
        await delay(20 * 2 ** attempt);
        continue;
      }
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const [recorded] = await client.getAttributes(flowId, ending);
        if (recorded) return recorded;
        throw new HttpError(409, "The Dex run ended without a refill or STOP");
      }
      throw error;
    }
  }
}

function iso(time: number | null | undefined): string | null {
  return time == null ? null : new Date(time).toISOString();
}

export function createController(client: Client, flow: PrescriptionReminderFlow) {
  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?")[0] ?? "";
    const match = /^\/prescriptions\/([A-Za-z0-9_-]{1,100})(?:\/(refill|stop))?$/.exec(path);
    if (!match) throw new HttpError(404, "Route not found");

    const [, fillId, action] = match;
    const flowId = `prescription-refill-${fillId}`;

    if (request.method === "POST" && action) {
      const result = await stopReminders(client, flow, flowId, action as Ending["reason"]);
      json(response, 200, { fillId, status: "stopped", ...result });
      return;
    }

    if (request.method === "POST" && !action) {
      const fill = await readFill(request);
      const requestId = createHash("sha256").update(JSON.stringify(fill)).digest("hex");
      const runId = await client.startFlow(flow, flowId, fill, {
        requestId,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        timeoutMs: 0,
      });
      json(response, 202, { fillId, flowId, runId });
      return;
    }

    if (request.method === "GET" && !action) {
      const [schedule, stopped] = await client.getAttributes(flowId, progress, ending);
      json(response, 200, {
        fillId,
        flowId,
        status: stopped ? "stopped" : schedule ? "active" : "initializing",
        reason: stopped?.reason ?? null,
        stoppedAt: stopped?.stoppedAt ?? null,
        timeStatus: schedule?.timeStatus ?? null,
        firstReminderAt: iso(schedule?.firstReminderAt),
        nextReminderAt: stopped ? null : iso(schedule?.nextReminderAt),
        remindersSent: schedule?.remindersSent ?? 0,
        lastSentAt: iso(schedule?.lastSentAt),
        deliveryUncertain: schedule?.deliveryUncertain ?? false,
      });
      return;
    }

    response.setHeader("allow", action ? "POST" : "GET, POST");
    throw new HttpError(405, "Method not allowed");
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) {
        json(response, error.status, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        json(response, 404, { error: "Prescription fill not found" });
      } else if (error instanceof FlowAlreadyStartedError) {
        json(response, 409, { error: "Prescription fill ID is already in use" });
      } else {
        console.error(error);
        const status = error instanceof DexServiceError ? 503 : 500;
        json(response, status, { error: status === 503 ? "Dex request failed" : "Internal error" });
      }
    });
  });
}
