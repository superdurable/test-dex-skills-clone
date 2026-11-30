import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { FlowAlreadyStartedError, FlowNotFoundError, RpcLockConflictError } from "@superdurable/dex";
import { PurchaseOrderController } from "./controller.js";

class InvalidRequest extends Error {}

function validateNumber(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new InvalidRequest("Provide a purchase order number.");
  }
  return value;
}

function readPathNumber(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    throw new InvalidRequest("Provide a URL-encoded purchase order number.");
  }
  return validateNumber(decoded);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 8_192) throw new InvalidRequest("Request body is too large.");
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new InvalidRequest("Provide a JSON object.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new InvalidRequest("Provide a JSON object.");
  }
  return body as Record<string, unknown>;
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export function createControllerServer(controller: PurchaseOrderController) {
  return createServer(async (request, response) => {
    try {
      const path = request.url?.split("?", 1)[0] ?? "/";
      if (request.method === "POST" && path === "/purchase-orders") {
        const body = await readJson(request);
        return send(response, 201, await controller.start(validateNumber(body.purchase_order_number)));
      }

      const route = /^\/purchase-orders\/([^/]+)(?:\/(confirm|decline|cancel))?$/.exec(path);
      if (route) {
        const number = readPathNumber(route[1]);
        const action = route[2];
        if (request.method === "GET" && !action) {
          return send(response, 200, await controller.read(number));
        }
        if (request.method === "POST" && action === "cancel") {
          const result = await controller.act(number, { action });
          return send(response, result.accepted ? 200 : 409, result);
        }
        if (request.method === "POST" && (action === "confirm" || action === "decline")) {
          const body = await readJson(request);
          const note = typeof body.note === "string" ? body.note.trim() : "";
          if (!note || [...note].length > 500) {
            throw new InvalidRequest("Provide a note of 1 to 500 characters.");
          }
          const result = await controller.act(number, { action, note });
          return send(response, result.accepted ? (action === "decline" ? 202 : 200) : 409, result);
        }
      }
      send(response, 404, { error: "Route not found." });
    } catch (error) {
      if (error instanceof InvalidRequest) {
        send(response, 400, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Purchase order not found." });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "Purchase order number already exists." });
      } else if (error instanceof RpcLockConflictError) {
        send(response, 503, { error: "Purchase order is busy. Retry the action." });
      } else {
        console.error(error);
        send(response, 500, { error: "Could not process purchase order request." });
      }
    }
  });
}
