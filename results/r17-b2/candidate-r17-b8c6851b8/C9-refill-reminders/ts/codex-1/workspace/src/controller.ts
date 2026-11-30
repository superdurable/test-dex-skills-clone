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
import { decodeFill, progress, reminderStatus, type EndReason, type PrescriptionRefillFlow } from "./refill-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const MAX_BODY_BYTES = 8_192;
const FILL_ROUTE = /^\/fills\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})(?:\/(refill|reply))?$/;

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON body");
  }
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function endReminders(client: Client, flow: PrescriptionRefillFlow, flowId: string, reason: EndReason) {
  const deadline = Date.now() + 12_000;
  for (;;) {
    try {
      return await client.invokeRPCWithOptions(flow.endReminders, flowId, { reason }, {
        requestId: `end-${reason}`,
      });
    } catch (error) {
      if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
        const [state] = await client.getAttributes(flowId, progress);
        if (state?.endReason) return { endReason: state.endReason };
        throw new HttpError(409, "This fill is no longer active");
      }
      if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) throw error;
      // Older Dex Servers can report contention immediately instead of waiting.
      await delay(100);
    }
  }
}

export function createController(client: Client, flow: PrescriptionRefillFlow) {
  return createServer(async (request, response) => {
    try {
      const path = request.url?.split("?")[0] ?? "";
      const [ , fillId, action ] = FILL_ROUTE.exec(path) ?? [];
      if (!fillId) throw new HttpError(404, "Unknown route");

      const flowId = `prescription-refill-${fillId}`;

      if (request.method === "PUT" && !action) {
        const body = await readJson(request);
        let input;
        try {
          input = decodeFill(body);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          throw new HttpError(400, error.message);
        }

        const requestId = createHash("sha256").update(JSON.stringify(input)).digest("hex");
        const runId = await client.startFlow(flow, flowId, input, {
          requestId,
          ignoreAlreadyStarted: true,
          idReusePolicy: IdReusePolicy.DISALLOW,
        });
        writeJson(response, 202, { fillId, flowId, runId });
        return;
      }

      if (request.method === "GET" && !action) {
        const [state] = await client.getAttributes(flowId, progress);
        writeJson(response, 200, { fillId, ...reminderStatus(state) });
        return;
      }

      if (request.method === "POST" && action) {
        if (action === "reply") {
          const body = await readJson(request);
          const text = (body as { text?: unknown } | null)?.text;
          if (typeof text !== "string" || text.trim().toUpperCase() !== "STOP") {
            throw new HttpError(400, "Expected a STOP reply");
          }
        }

        const reason = action === "refill" ? "refilled" : "stop_reply";
        const result = await endReminders(client, flow, flowId, reason);
        writeJson(response, 200, { fillId, ...result });
        return;
      }

      response.setHeader("Allow", action ? "POST" : "GET, PUT");
      throw new HttpError(405, "Method not allowed");
    } catch (error) {
      if (error instanceof HttpError) {
        writeJson(response, error.status, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        writeJson(response, 409, { error: "This fill ID already has different start data" });
      } else if (error instanceof FlowNotFoundError) {
        writeJson(response, 404, { error: "Fill not found" });
      } else if (error instanceof DexServiceError) {
        console.error("Dex request failed", error.name, error.code);
        writeJson(response, 503, { error: "Dex request could not be confirmed. Retry the same request." });
      } else {
        console.error("Controller request failed", error instanceof Error ? error.name : "Unknown error");
        writeJson(response, 500, { error: "Controller request failed" });
      }
    }
  });
}
