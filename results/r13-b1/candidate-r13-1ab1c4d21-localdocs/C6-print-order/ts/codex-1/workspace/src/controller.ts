import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client, FlowAlreadyStartedError, FlowNotFoundError, InitialAttribute } from "@superdurable/dex";
import { InvalidOrder, parseOrder } from "./order.js";
import { PrintOrder, orderState } from "./print-order.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function flowIdFor(orderNumber: string): string {
  return `print-order-${digest(orderNumber)}`;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  request.setEncoding("utf8");
  let body = "";
  for await (const chunk of request) {
    body += chunk;
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new InvalidOrder("Expected a JSON request body");
  }
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

export function createOrdersController(client: Client, flow: PrintOrder) {
  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (request.method === "POST" && url.pathname === "/orders") {
        const order = parseOrder(await readJson(request));
        const flowId = flowIdFor(order.order_number);
        const runId = await client.startFlow(flow, flowId, order, {
          requestId: digest(JSON.stringify(order)),
          ignoreAlreadyStarted: true,
          attributes: [InitialAttribute.of(orderState, { status: "rendering" })],
        });
        response.setHeader("Location", `/orders?${new URLSearchParams({ order_number: order.order_number })}`);
        sendJson(response, 202, { order_number: order.order_number, flow_id: flowId, run_id: runId });
        return;
      }

      if (request.method === "GET" && url.pathname === "/orders") {
        const orderNumber = url.searchParams.get("order_number");
        if (!orderNumber?.trim()) {
          throw new InvalidOrder("order_number must be a nonempty string");
        }
        const [state] = await client.getAttributes(flowIdFor(orderNumber), orderState);
        if (!state) {
          throw new Error("Missing print order state");
        }
        sendJson(response, 200, { order_number: orderNumber, ...state });
        return;
      }
      sendJson(response, 404, { error: "Route not found" });
    } catch (error) {
      if (error instanceof InvalidOrder) {
        sendJson(response, 400, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        sendJson(response, 409, { error: "Order number already has a different submission" });
      } else if (error instanceof FlowNotFoundError) {
        sendJson(response, 404, { error: "Order not found" });
      } else {
        console.error(error);
        sendJson(response, 500, { error: "Unable to process order request" });
      }
    }
  });
}
