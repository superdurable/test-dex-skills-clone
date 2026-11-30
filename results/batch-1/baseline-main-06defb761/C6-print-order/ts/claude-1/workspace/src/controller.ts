import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, InitialAttribute, Registry, Worker,
  openBlobCache,
} from "@superdurable/dex";
import { fakeRenderService } from "./fake-render-service.js";
import { orderStatus, packingSummary, PrintOrderFlow } from "./print-order-flow.js";
import { MAX_PHOTOS_PER_ORDER, type OrderStatus, type PackingSummary, type PrintOrder } from "./types.js";

export interface OrderState {
  readonly status: OrderStatus;
  /** Present once the order is ready (or failed with its per-photo results). */
  readonly packingSummary?: PackingSummary;
}

export class OrderController {
  public constructor(private readonly client: Client, private readonly flow: PrintOrderFlow) {}

  /** User action: submit an order. Idempotent per order ID. */
  public async submitOrder(order: PrintOrder): Promise<"accepted" | "already-submitted"> {
    const ids = new Set(order.photos.map((p) => p.photoId));
    if (order.photos.length < 1 || order.photos.length > MAX_PHOTOS_PER_ORDER || ids.size !== order.photos.length) {
      throw new RangeError(`an order needs 1..${MAX_PHOTOS_PER_ORDER} photos with unique photo IDs`);
    }
    try {
      await this.client.startFlow(this.flow, `order-${order.orderId}`, order, {
        requestId: `submit-order-${order.orderId}`,
        ignoreAlreadyStarted: true,
        idReusePolicy: IdReusePolicy.DISALLOW,
        attributes: [InitialAttribute.of(orderStatus, "rendering")],
      });
      return "accepted";
    } catch (error: unknown) {
      if (error instanceof FlowAlreadyStartedError) return "already-submitted";
      throw error;
    }
  }

  /** Staff read: still rendering or ready, plus the packing summary once available. */
  public async getOrderState(orderId: string): Promise<OrderState | undefined> {
    try {
      const [status, summary] = await this.client.getAttributes(`order-${orderId}`, orderStatus, packingSummary);
      return { status: (status ?? "rendering") as OrderStatus, packingSummary: summary };
    } catch (error: unknown) {
      if (error instanceof FlowNotFoundError) return undefined;
      throw error;
    }
  }

  public async waitUntilFinished(orderId: string, timeoutMs: number): Promise<void> {
    await this.client.waitForFlow(`order-${orderId}`, timeoutMs);
  }
}

/** Starts the Worker and Client, then runs a demo order against the Dex Server. */
async function main(): Promise<void> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const flow = new PrintOrderFlow(fakeRenderService);
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), "photo-orders-"));
  const blobCache = openBlobCache({ directory: dir, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    const controller = new OrderController(client, flow);
    const orderId = `demo-${process.argv[2] ?? "1"}`;
    const photos = Array.from({ length: 200 }, (_, i) => ({ photoId: `p${i}`, printSize: "10x15", paperType: "glossy" }));
    console.log(await controller.submitOrder({ orderId, photos }));
    console.log((await controller.getOrderState(orderId))?.status);
    await controller.waitUntilFinished(orderId, 60_000);
    const state = await controller.getOrderState(orderId);
    console.log(state?.status, state?.packingSummary?.photoCount, new Set(state?.packingSummary?.results.map((r) => r.photoId)).size);
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
