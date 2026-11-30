import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import {
  DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
  IdReusePolicy, InitialAttribute, RpcLockConflictError, type Client,
} from "@superdurable/dex";
import {
  isActionKind, isNote, isObject, isOrderNumber,
  type ActionKind, type OrderAction, type OrderActionBatch, type OrderState,
} from "./order.js";
import { orderState, type PurchaseOrderFlow } from "./purchase-order-flow.js";

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

interface ActionBucket {
  readonly receivedAt: number;
  readonly actions: Map<ActionKind, OrderAction>;
  readonly result: Promise<OrderState>;
}

function clockMillisecond(): number {
  return Math.floor(performance.timeOrigin + performance.now());
}

class PurchaseOrders {
  private readonly buckets = new Map<string, ActionBucket>();

  constructor(private readonly client: Client, private readonly flow: PurchaseOrderFlow) {}

  async start(orderNumber: string): Promise<OrderState> {
    await this.client.startFlow(this.flow, orderNumber, undefined, {
      requestId: `place:${orderNumber}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
      attributes: [
        InitialAttribute.of(orderState, { purchase_order_number: orderNumber, status: "waiting" }),
      ],
    });
    return this.read(orderNumber);
  }

  async read(orderNumber: string): Promise<OrderState> {
    const [state] = await this.client.getAttributes(orderNumber, orderState);
    if (!state) throw new HttpError(404, "Purchase order not found");
    return state;
  }

  act(orderNumber: string, action: OrderAction): Promise<OrderState> {
    const receivedAt = clockMillisecond();
    const previous = this.buckets.get(orderNumber);
    if (previous?.receivedAt === receivedAt) {
      if (!previous.actions.has(action.kind)) previous.actions.set(action.kind, action);
      return previous.result;
    }

    const actions = new Map([[action.kind, action]]);
    const result = this.flushAfterMillisecond(orderNumber, receivedAt, actions, previous);
    const bucket = { receivedAt, actions, result };
    this.buckets.set(orderNumber, bucket);
    const cleanup = () => {
      if (this.buckets.get(orderNumber) === bucket) this.buckets.delete(orderNumber);
    };
    result.then(cleanup, cleanup);
    return result;
  }

  private async flushAfterMillisecond(
    orderNumber: string,
    receivedAt: number,
    actions: Map<ActionKind, OrderAction>,
    previous: ActionBucket | undefined,
  ): Promise<OrderState> {
    while (clockMillisecond() === receivedAt) await delay(1);
    if (previous) await previous.result.catch(() => undefined);
    return this.submit(orderNumber, { receivedAt, actions: [...actions.values()] });
  }

  private async submit(orderNumber: string, batch: OrderActionBatch): Promise<OrderState> {
    const requestId = randomUUID();
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.client.invokeRPCWithOptions(
          this.flow.applyOrderActions, orderNumber, batch, { requestId },
        );
      } catch (error) {
        if (error instanceof FlowClosingError || error instanceof FlowNotActiveOrNotFoundError) {
          return this.read(orderNumber);
        }
        if (!(error instanceof RpcLockConflictError) || attempt === 5) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 8192) {
      request.resume();
      throw new HttpError(413, "Request body is too large");
    }
    chunks.push(bytes);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
  if (!isObject(parsed)) throw new HttpError(400, "Request body must be an object");
  return parsed;
}

function send(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

export function createController(client: Client, flow: PurchaseOrderFlow): Server {
  const orders = new PurchaseOrders(client, flow);

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split("?", 1)[0];
    if (request.method === "POST" && path === "/purchase-orders") {
      const { purchase_order_number } = await readBody(request);
      if (!isOrderNumber(purchase_order_number)) throw new HttpError(400, "Invalid purchase order number");
      send(response, 200, await orders.start(purchase_order_number));
      return;
    }

    const match = /^\/purchase-orders\/([^/]+)(?:\/([^/]+))?$/.exec(path ?? "");
    const orderNumber = match?.[1];
    const kind = match?.[2];
    if (!isOrderNumber(orderNumber)) throw new HttpError(404, "Route not found");

    if (request.method === "GET" && kind === undefined) {
      send(response, 200, await orders.read(orderNumber));
      return;
    }
    if (request.method === "POST" && isActionKind(kind)) {
      const { note } = await readBody(request);
      if (!(kind === "cancel" && note === undefined) && !isNote(note)) {
        throw new HttpError(400, "A note of 1 to 500 characters is required when supplied for cancellation and for every supplier reply");
      }
      send(response, 200, await orders.act(orderNumber, {
        kind, note: typeof note === "string" ? note.trim() : undefined,
      }));
      return;
    }
    throw new HttpError(404, "Route not found");
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (error instanceof HttpError) {
        send(response, error.status, { error: error.message });
      } else if (error instanceof FlowNotFoundError) {
        send(response, 404, { error: "Purchase order not found" });
      } else {
        console.error(error);
        if (error instanceof DexServiceError) {
          send(response, 503, { error: "Dex could not complete the request. Read the order state before retrying." });
        } else {
          send(response, 500, { error: "Internal server error" });
        }
      }
    });
  });
}
