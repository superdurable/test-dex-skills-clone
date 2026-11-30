import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client, FlowAlreadyStartedError, FlowNotFoundError, InitialAttribute } from "@superdurable/dex";
import { orderState, parseOrder, type PhotoPrintOrder } from "./print-order.js";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function orderFlowId(orderNumber: string): string {
  return `photo-print-order-${digest(orderNumber)}`;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_BODY_BYTES) {
      request.resume();
      throw new RequestError(413, "Order exceeds the 16 MiB request limit.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "Supply a JSON order.");
  }
}

export function createOrderController(client: Client, flow: PhotoPrintOrder) {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.method === "POST" && url.pathname === "/orders") {
      const body = await readBody(request);
      let order;
      try {
        order = parseOrder(body);
      } catch (error) {
        if (error instanceof TypeError) throw new RequestError(400, error.message);
        throw error;
      }

      const flowId = orderFlowId(order.order_number);
      const runId = await client.startFlow(flow, flowId, order, {
        requestId: digest(JSON.stringify(order)),
        ignoreAlreadyStarted: true,
        attributes: [InitialAttribute.of(orderState, { status: "rendering" })],
      });
      send(response, 202, { order_number: order.order_number, flow_id: flowId, run_id: runId });
      return;
    }

    if (request.method === "GET" && url.pathname === "/orders") {
      const orderNumber = url.searchParams.get("order_number");
      if (!orderNumber?.trim()) throw new RequestError(400, "Supply an order_number.");

      const flowId = orderFlowId(orderNumber);
      const info = await client.describeFlow(flowId);
      const [state] = await client.getAttributes(flowId, orderState);
      if (state?.status === "ready" || state?.status === "failed") {
        send(response, 200, { order_number: orderNumber, ...state });
      } else {
        send(response, 200, {
          order_number: orderNumber,
          status: info.status === "running" ? "rendering" : "failed",
        });
      }
      return;
    }

    throw new RequestError(404, "Route not found.");
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof RequestError) {
        send(response, error.status, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        send(response, 409, { error: "This order number already has a different submission." });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Order not found." });
      } else {
        console.error(error);
        send(response, 500, { error: "The order request could not be completed." });
      }
    });
  });
}
