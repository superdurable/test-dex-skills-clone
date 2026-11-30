import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, IdReusePolicy, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import {
  PrescriptionReminders, schedule, stopReason, type Fill, type StopReason,
} from "./prescription-reminders.js";

const MAX_BODY_BYTES = 16_384;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readFill(request: IncomingMessage): Promise<Fill> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes: Buffer = chunk;
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(bytes);
  }

  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON body");
  }
  if (typeof value !== "object" || value === null ||
      !("phoneNumber" in value) || typeof value.phoneNumber !== "string" ||
      !value.phoneNumber.trim() || value.phoneNumber.length > 64 ||
      !("firstReminderAt" in value) || typeof value.firstReminderAt !== "string") {
    throw new HttpError(400, "Expected a phoneNumber and a firstReminderAt string");
  }
  return { phoneNumber: value.phoneNumber.trim(), firstReminderAt: value.firstReminderAt };
}

function respond(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  }).end(JSON.stringify(body));
}

async function endReminders(
  client: Client, flow: PrescriptionReminders, flowId: string, reason: StopReason,
): Promise<string> {
  const deadline = Date.now() + 30_000;
  let backoffMs = 25;
  for (;;) {
    try {
      return await client.invokeRPCWithOptions(flow.endReminders, flowId, reason, {
        requestId: `end-reminders:${reason}`,
      });
    } catch (error) {
      if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
        const [endedBy] = await client.getAttributes(flowId, stopReason);
        if (endedBy) return endedBy;
        throw new HttpError(409, "The reminder process is no longer active");
      }
      if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) throw error;
      await delay(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 250);
    }
  }
}

export function createController(client: Client, flow: PrescriptionReminders) {
  return createServer(async (request, response) => {
    try {
      const path = request.url?.split("?")[0];
      const route = /^\/prescriptions\/([a-zA-Z0-9_-]{1,100})(?:\/(refill|stop))?$/.exec(path ?? "");
      if (!route) throw new HttpError(404, "Route not found");
      const [, fillId, action] = route;
      const flowId = `prescription-reminders-${fillId}`;

      if (request.method === "POST" && action) {
        const endedBy = await endReminders(client, flow, flowId, action === "refill" ? "refilled" : "stop");
        return respond(response, 200, { fillId, status: "ended", endedBy });
      }

      if (request.method === "POST") {
        const fill = await readFill(request);
        const digest = createHash("sha256").update(JSON.stringify(fill)).digest("hex");
        const runId = await client.startFlow(flow, flowId, fill, {
          idReusePolicy: IdReusePolicy.DISALLOW,
          requestId: `start:${digest}`,
          ignoreAlreadyStarted: true,
          timeoutMs: 0,
        });
        return respond(response, 202, { fillId, flowId, runId });
      }

      if (request.method === "GET" && !action) {
        const [current, endedBy] = await client.getAttributes(flowId, schedule, stopReason);
        const nextAttemptAt = current && !endedBy ? new Date(current.nextAttemptAtMs).toISOString() : null;
        return respond(response, 200, {
          fillId,
          status: endedBy ? "ended" : current ? "active" : "initializing",
          endedBy: endedBy ?? null,
          firstReminderTimeUnreadable: current?.firstReminderTimeUnreadable ?? null,
          nextAttemptAt,
          remindersSent: current?.remindersSent ?? 0,
          deliveryUnconfirmed: current?.deliveryUnconfirmed ?? false,
        });
      }

      response.setHeader("allow", action ? "POST" : "GET, POST");
      throw new HttpError(405, "Method not allowed");
    } catch (error) {
      if (error instanceof HttpError) return respond(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError) return respond(response, 404, { error: "Fill not found" });
      if (error instanceof FlowAlreadyStartedError) {
        return respond(response, 409, { error: "This fill ID already has a reminder process" });
      }
      if (error instanceof DexServiceError) {
        console.error("Dex request failed", error.operation, error.code, error.subStatus);
        return respond(response, 503, { error: "Dex request could not be confirmed. Retry the same request." });
      }
      console.error("Controller error", error instanceof Error ? error.name : "unknown");
      return respond(response, 500, { error: "Internal error" });
    }
  });
}
