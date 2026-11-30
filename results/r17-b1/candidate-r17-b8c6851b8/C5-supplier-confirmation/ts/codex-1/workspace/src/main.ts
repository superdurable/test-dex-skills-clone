import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { once } from "node:events";
import { PurchaseOrderController } from "./controller.js";
import { FulfilmentService } from "./fulfilment.js";
import { createHttpController } from "./http.js";
import { OrderArchive } from "./order-archive.js";
import { PurchaseOrderFlow } from "./purchase-order.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

const port = Number(process.env.PORT ?? 3000);
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const fulfilment = new FulfilmentService(servicesUrl);
const archive = new OrderArchive(process.env.ORDER_ARCHIVE_PATH ?? ".dex-local/orders.sqlite");
const flow = new PurchaseOrderFlow(fulfilment, archive);
const registry = new Registry([flow]);
const cache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIRECTORY ?? ".dex-local/blob-cache",
  maxBytes: 64 * 1024 * 1024,
});
const worker = new Worker(registry, cache, { serverAddress });
const client = new Client(registry, cache, { serverAddress });
const server = createHttpController(new PurchaseOrderController(client, flow, archive));

async function closeDex(): Promise<void> {
  try {
    await worker.close();
  } finally {
    try {
      await client.close();
    } finally {
      try {
        cache.close();
      } finally {
        archive.close();
      }
    }
  }
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await once(server.listen(port, "127.0.0.1"), "listening");
} catch (error) {
  await closeDex();
  throw error;
}

const address = server.address();
console.log(`Purchase order controller listening on http://127.0.0.1:${typeof address === "object" ? address?.port : port} (PID ${process.pid})`);

function shutdown(): void {
  process.off("SIGTERM", shutdown);
  process.off("SIGINT", shutdown);
  server.close(() => {
    closeDex().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
