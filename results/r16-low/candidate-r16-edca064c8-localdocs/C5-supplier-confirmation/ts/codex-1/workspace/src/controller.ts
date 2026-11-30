import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
  FlowNotFoundError, InitialAttribute, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import {
  orderState, type PurchaseOrder, type OrderAction, type OrderDecision, type OrderState,
} from "./purchase-order.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readObject(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      request.resume();
      throw new HttpError(413, "JSON body is too large");
    }
    chunks.push(chunk);
  }

  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Expected a JSON object");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function orderNumber(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value)) {
    throw new HttpError(400, "Expected a purchase order number of up to 100 letters, digits, dots, underscores or hyphens");
  }
  return value;
}

function supplierNote(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim().length > 500) {
    throw new HttpError(400, "Expected a note of 1–500 characters");
  }
  return value.trim();
}

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(data));
}

const flowIdFor = (number: string) => `purchase-order-${number}`;
type Batch = {
  millisecond: number;
  actions: OrderAction[];
  completed: Promise<OrderDecision>;
};

export class PurchaseOrderController {
  private readonly latestBatch = new Map<string, Batch>();

  constructor(
    private readonly client: Client,
    private readonly flow: PurchaseOrder,
  ) {}

  async place(number: string): Promise<OrderState> {
    const flowId = flowIdFor(number);
    await this.client.startFlow(this.flow, flowId, undefined, {
      requestId: `place-${flowId}`,
      ignoreAlreadyStarted: true,
      attributes: [InitialAttribute.of(orderState, {
        purchase_order_number: number,
        status: "waiting",
      })],
      configOverride: { stepDurability: "sync" },
    });
    return this.read(number);
  }

  async read(number: string): Promise<OrderState> {
    const [state] = await this.client.getAttributes(flowIdFor(number), orderState);
    if (!state) throw new Error("Purchase order has no state");
    return state;
  }

  async act(number: string, action: OrderAction): Promise<{ accepted: boolean; state: OrderState }> {
    const receivedMillisecond = Math.floor(performance.now());
    const previous = this.latestBatch.get(number);
    let batch: Batch;
    if (previous?.millisecond === receivedMillisecond) {
      batch = previous;
    } else {
      const actions: OrderAction[] = [];
      const completed = (async () => {
        // Yield beyond the current millisecond, then preserve per-order arrival order.
        await delay(1);
        await previous?.completed.catch(() => undefined);
        return this.decide(number, actions);
      })().finally(() => {
        if (this.latestBatch.get(number) === batch) this.latestBatch.delete(number);
      });
      batch = { millisecond: receivedMillisecond, actions, completed };
      this.latestBatch.set(number, batch);
    }

    const index = batch.actions.push(action) - 1;
    const result = await batch.completed;
    return { accepted: result.winner === index, state: result.state };
  }

  private async decide(number: string, actions: readonly OrderAction[]): Promise<OrderDecision> {
    const requestId = randomUUID();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPCWithOptions(this.flow.decide, flowIdFor(number), actions, { requestId });
      } catch (error) {
        if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowClosingError) {
          return { state: await this.read(number), winner: null };
        }
        if (!(error instanceof RpcLockConflictError) || attempt === 6) throw error;
        await delay(10 * (attempt + 1));
      }
    }
  }
}

export function createControllerServer(controller: PurchaseOrderController) {
  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? "").split("?", 1)[0];
    if (request.method === "POST" && path === "/purchase-orders") {
      const body = await readObject(request);
      send(response, 201, await controller.place(orderNumber(body.purchase_order_number)));
      return;
    }

    const match = /^\/purchase-orders\/([^/]+)(?:\/(confirm|decline|cancel))?$/.exec(path);
    if (match) {
      const number = orderNumber(match[1]);
      const kind = match[2];
      if (request.method === "GET" && !kind) {
        send(response, 200, await controller.read(number));
        return;
      }
      if (request.method === "POST" && (kind === "confirm" || kind === "decline" || kind === "cancel")) {
        const action: OrderAction = kind === "cancel"
          ? { kind }
          : { kind, note: supplierNote((await readObject(request)).note) };
        send(response, 200, await controller.act(number, action));
        return;
      }
      response.setHeader("Allow", kind ? "POST" : "GET");
      throw new HttpError(405, "Method not allowed");
    }

    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    void route(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) send(response, error.status, { error: error.message });
      else if (error instanceof FlowNotFoundError) send(response, 404, { error: "Purchase order not found" });
      else if (error instanceof FlowAlreadyStartedError) send(response, 409, { error: "Purchase order number already exists" });
      else {
        console.error("Purchase order request failed", error);
        const status = error instanceof DexServiceError ? 503 : 500;
        send(response, status, { error: status === 503 ? "Dex unavailable" : "Internal error" });
      }
    });
  });
}
