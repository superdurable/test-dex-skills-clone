import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpRenderClient, PrintOrderFlow, orderStatus, packingSummary, type PackingSummary, type PrintOrder } from "./order-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const renderUrl = process.env.DEX_TEST_SERVICES_URL;
if (!renderUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

export async function startApp() {
  const flow = new PrintOrderFlow(() => new HttpRenderClient(renderUrl!));
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "print-orders-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) { await worker.close(); blobCache.close(); throw e; }
  const client = new Client(registry, blobCache, { serverAddress });
  return {
    // Controller: start an order (Flow ID = order number; a repeated start with the same request ID is ignored).
    async startOrder(order: PrintOrder): Promise<string> {
      return client.startFlow(flow, `order-${order.orderNumber}`, order, { ignoreAlreadyStarted: true, requestId: `start-${order.orderNumber}` });
    },
    // Staff read: status and, once ready, packing summary.
    async getOrder(orderNumber: string): Promise<{ status: string; packingSummary?: PackingSummary }> {
      const [status, summary] = await client.getAttributes(`order-${orderNumber}`, orderStatus, packingSummary);
      return { status: status ?? "rendering", packingSummary: summary };
    },
    waitForOrder: (orderNumber: string, timeoutMs: number) => client.waitForFlow(`order-${orderNumber}`, timeoutMs),
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startApp();
  const photos = Array.from({ length: 5 }, (_, i) => ({ photoId: `P-${i + 1}`, printSize: "10x15", paperType: "glossy" }));
  const orderNumber = process.argv[2] ?? `ORD-${process.pid}`;
  await app.startOrder({ orderNumber, photos });
  console.log("started", orderNumber);
  const result = await app.waitForOrder(orderNumber, 10 * 60_000);
  console.log(result.status, JSON.stringify(await app.getOrder(orderNumber), null, 1));
  await app.stop();
}
