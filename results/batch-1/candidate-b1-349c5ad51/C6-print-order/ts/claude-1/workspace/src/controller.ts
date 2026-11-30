// Minimal controller: starts an order, then reads its state until it is ready.
// Run against a local Dex Server: `dexcli dev`, then `npm start`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, IdReusePolicy, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { PrintOrderFlow, type OrderState, type PrintOrder } from "./order-flow.js";
import { FixedRenderService } from "./render-service.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

export async function startOrder(client: Client, flow: PrintOrderFlow, order: PrintOrder): Promise<void> {
  // Stable Flow ID and request ID: a replayed submission attaches to the same run.
  await client.startFlow(flow, `print-order-${order.orderId}`, order, {
    requestId: `start-print-order-${order.orderId}`,
    idReusePolicy: IdReusePolicy.DISALLOW,
    ignoreAlreadyStarted: true,
  });
}

export async function readOrderState(client: Client, flow: PrintOrderFlow, orderId: string): Promise<OrderState> {
  return client.invokeRPC(flow.getOrderState, `print-order-${orderId}`);
}

async function main(): Promise<void> {
  const flow = new PrintOrderFlow(new FixedRenderService());
  const registry = new Registry([flow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "print-orders-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });

    const orderId = `demo-${process.argv[2] ?? "1"}`;
    const photos = Array.from({ length: 5 }, (_, i) => ({ photoId: `photo-${i + 1}`, printSize: "10x15", paperType: "glossy" }));
    await startOrder(client, flow, { orderId, photos });
    console.log("state after start:", JSON.stringify(await readOrderState(client, flow, orderId)));

    await client.waitForFlow(`print-order-${orderId}`, 60_000);
    console.log("final state:", JSON.stringify(await readOrderState(client, flow, orderId), null, 2));
  } finally {
    await worker.close();
    await client.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
