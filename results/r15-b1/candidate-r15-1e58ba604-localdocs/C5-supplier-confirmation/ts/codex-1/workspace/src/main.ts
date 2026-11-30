import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { FulfilmentService } from "./fulfilment.js";
import { PurchaseOrderFlow } from "./purchase-order-flow.js";

const fulfilmentUrl = process.env.DEX_TEST_SERVICES_URL;
if (!fulfilmentUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided fulfilment service base URL");

const port = Number(process.env.PORT ?? 8080);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const flow = new PurchaseOrderFlow(new FulfilmentService(fulfilmentUrl));
const registry = new Registry([flow]);
const cache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
  maxBytes: 64 << 20,
});
const worker = new Worker(registry, cache, { serverAddress });
const client = new Client(registry, cache, { serverAddress });
const server = createController(client, flow);

async function stop(): Promise<void> {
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

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const listening = once(server, "listening");
  server.listen(port, "127.0.0.1");
  await listening;
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`Purchase order controller listening at http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }
  const shutdown = () => {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    stop().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} catch (error) {
  await stop();
  throw error;
}
