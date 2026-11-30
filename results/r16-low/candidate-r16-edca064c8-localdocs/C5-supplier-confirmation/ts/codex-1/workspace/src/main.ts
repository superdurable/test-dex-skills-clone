import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { PurchaseOrderController, createControllerServer } from "./controller.js";
import { FulfilmentService } from "./fulfilment.js";
import { PurchaseOrder } from "./purchase-order.js";

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("PORT must be an integer from 0 to 65535");
  }

  const flow = new PurchaseOrder(new FulfilmentService(servicesUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 32 * 1024 * 1024,
  });
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, { serverAddress });
  const server = createControllerServer(new PurchaseOrderController(client, flow));

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    const shutdown = Promise.race([once(process, "SIGINT"), once(process, "SIGTERM")]);
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP controller has no TCP address");
    console.log(`Purchase order controller listening on http://127.0.0.1:${address.port}`);
    await shutdown;
  } finally {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
        }
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
