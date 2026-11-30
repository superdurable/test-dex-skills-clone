import {
  DexServiceError,
  FlowAlreadyStartedError,
  FlowNotFoundError,
  RpcLockConflictError,
} from "@superdurable/dex";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { PurchaseOrderController } from "./controller.js";
import { supplierReply, type OrderAction } from "./purchase-order.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function jsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 8_192) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(chunk);
  }

  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return body as Record<string, unknown>;
}

function orderNumber(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 120) {
    throw new HttpError(400, "purchase_order_number must contain 1 to 120 characters");
  }
  return value;
}

function send(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function route(
  controller: PurchaseOrderController,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const path = request.url?.split("?", 1)[0] ?? "/";
  if (path === "/purchase-orders" && request.method === "POST") {
    const body = await jsonBody(request);
    send(response, 202, await controller.place(orderNumber(body.purchase_order_number)));
    return;
  }

  const match = /^\/purchase-orders\/([^/]+)(?:\/(confirm|decline|cancel))?$/.exec(path);
  if (!match?.[1]) throw new HttpError(404, "Route not found");
  let number: string;
  try {
    number = orderNumber(decodeURIComponent(match[1]));
  } catch (error) {
    if (error instanceof URIError) throw new HttpError(400, "Invalid purchase order number");
    throw error;
  }

  const action = match[2];
  if (!action && request.method === "GET") {
    send(response, 200, await controller.read(number));
    return;
  }
  if (action && request.method === "POST") {
    let input: OrderAction;
    if (action === "confirm" || action === "decline") {
      const body = await jsonBody(request);
      try {
        input = supplierReply(action, body.note);
      } catch (error) {
        if (error instanceof TypeError) throw new HttpError(400, error.message);
        throw error;
      }
    } else {
      input = { kind: "cancel" };
    }
    send(response, 200, await controller.act(number, input));
    return;
  }
  response.setHeader("allow", action ? "POST" : "GET");
  throw new HttpError(405, "Method not allowed");
}

export function createHttpController(controller: PurchaseOrderController) {
  return createServer((request, response) => {
    route(controller, request, response).catch((error: unknown) => {
      if (error instanceof HttpError) return send(response, error.status, { error: error.message });
      if (error instanceof FlowNotFoundError) return send(response, 404, { error: "Purchase order not found" });
      if (error instanceof FlowAlreadyStartedError) return send(response, 409, { error: "Purchase order already exists" });
      if (error instanceof RpcLockConflictError) {
        return send(response, 503, { error: "Purchase order is busy. Retry the action." });
      }
      if (error instanceof DexServiceError) {
        console.error(error);
        return send(response, 503, { error: "Dex request failed. Read the order to check its state." });
      }
      console.error(error);
      return send(response, 500, { error: "Internal server error" });
    });
  });
}
