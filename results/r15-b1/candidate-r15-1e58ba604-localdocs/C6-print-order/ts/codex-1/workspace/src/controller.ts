import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  FlowAlreadyStartedError,
  FlowNotFoundError,
  IdReusePolicy,
  type Client,
} from "@superdurable/dex";

import { decodeOrder, InvalidOrderError, orderNumber, type PackingSummary, type PrintOrderFlow } from "./print-order-flow.js";

const MAX_ORDER_BODY_BYTES = 1_048_576;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function flowId(number: string): string {
  return `print-order-${digest(number)}`;
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readOrder(request: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_ORDER_BODY_BYTES) {
      request.resume();
      throw new InvalidOrderError("Order body exceeds 1 MiB");
    }
    chunks.push(chunk);
  }
  return decodeOrder(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
}

export function createOrderController(client: Client, flow: PrintOrderFlow) {
  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "POST" && url.pathname === "/orders") {
      const order = await readOrder(request);
      const runId = await client.startFlow(flow, flowId(order.order_number), order, {
        idReusePolicy: IdReusePolicy.DISALLOW,
        requestId: digest(JSON.stringify(order)),
        ignoreAlreadyStarted: true,
      });
      response.setHeader("Location", `/orders?order_number=${encodeURIComponent(order.order_number)}`);
      reply(response, 202, { order_number: order.order_number, run_id: runId });
      return;
    }

    if (request.method === "GET" && url.pathname === "/orders") {
      const number = orderNumber(url.searchParams.get("order_number"));
      const id = flowId(number);
      const info = await client.describeFlow(id);
      const identity = { order_number: number, run_id: info.runId };
      if (info.status === "running") {
        reply(response, 200, { ...identity, status: "rendering" });
        return;
      }

      const result = await client.waitForFlow(id);
      if (result.status === "completed") {
        reply(response, 200, {
          ...identity,
          status: "ready",
          packing_summary: result.singleOutput<PackingSummary>(),
        });
        return;
      }

      reply(response, 200, {
        ...identity,
        status: "failed",
        error: result.errorMessage ?? `Dex run ended with status ${result.status}`,
      });
      return;
    }

    reply(response, 404, { error: "Route not found" });
  }

  return createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (error instanceof InvalidOrderError || error instanceof SyntaxError) {
        reply(response, 400, { error: error.message });
      } else if (error instanceof FlowAlreadyStartedError) {
        reply(response, 409, { error: "Order number already belongs to a different order" });
      } else if (error instanceof FlowNotFoundError) {
        reply(response, 404, { error: "Order not found" });
      } else {
        console.error("Order request failed", error);
        reply(response, 500, { error: "Order request failed" });
      }
    });
  });
}
