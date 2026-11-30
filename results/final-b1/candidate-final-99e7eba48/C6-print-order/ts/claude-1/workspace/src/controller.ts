import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, Registry, Worker, openBlobCache,
} from "@superdurable/dex";
import {
  PrintOrderFlow, orderState, packingSummary, type PackingSummary, type PrintOrder,
} from "./order-flow.js";
import { fixedRenderService, type RenderService } from "./render-service.js";

export type OrderView =
  | { readonly state: "unknown" }
  | { readonly state: "rendering" }
  | { readonly state: "rejected" }
  | { readonly state: "ready"; readonly packingSummary: PackingSummary };

const flowIdFor = (orderId: string) => `print-order-${orderId}`;

/** Minimal controller: start an order, and read its state. Orders have no user actions after start. */
export class OrderController {
  private constructor(
    private readonly flow: PrintOrderFlow,
    private readonly client: Client,
    private readonly stopAll: () => Promise<void>,
  ) {}

  public static async create(
    serverAddress: string,
    renderService: RenderService = fixedRenderService,
  ): Promise<OrderController> {
    const flow = new PrintOrderFlow(renderService);
    const registry = new Registry([flow]);
    const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "print-shop-")), maxBytes: 256 << 20 });
    const worker = new Worker(registry, blobCache, { serverAddress });
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    } catch (failure) {
      await worker.close();
      blobCache.close();
      throw failure;
    }
    const client = new Client(registry, blobCache, { serverAddress });
    return new OrderController(flow, client, async () => {
      await worker.close();
      await client.close();
      blobCache.close();
    });
  }

  /** Idempotent: resubmitting the same order ID attaches to the existing run. */
  public async startOrder(order: PrintOrder): Promise<{ flowId: string }> {
    const flowId = flowIdFor(order.orderId);
    try {
      await this.client.startFlow(this.flow, flowId, order, {
        requestId: `start-${flowId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
      });
    } catch (error: unknown) {
      if (!(error instanceof FlowAlreadyStartedError)) throw error;
      // The ID belongs to a different request: surface as a conflict.
      throw new Error(`order ${order.orderId} already exists`, { cause: error });
    }
    return { flowId };
  }

  public async getOrder(orderId: string): Promise<OrderView> {
    try {
      const [state, summary] = await this.client.getAttributes(flowIdFor(orderId), orderState, packingSummary);
      if (state === "ready" && summary !== undefined) return { state: "ready", packingSummary: summary };
      if (state === "rendering" || state === "rejected") return { state };
      return { state: "rendering" }; // accepted, first Step not yet committed
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return { state: "unknown" };
      throw error;
    }
  }

  public async waitUntilFinished(orderId: string, timeoutMs: number): Promise<OrderView> {
    await this.client.waitForFlow(flowIdFor(orderId), timeoutMs);
    return this.getOrder(orderId);
  }

  public stop(): Promise<void> {
    return this.stopAll();
  }
}

export function newOrderId(): string {
  return randomUUID();
}
