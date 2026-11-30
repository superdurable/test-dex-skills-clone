import { once } from "node:events";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";

import { createOrderController } from "./controller.js";
import { PrintOrderFlow } from "./print-order-flow.js";
import { RenderService } from "./render-service.js";

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) {
    throw new Error("DEX_TEST_SERVICES_URL is required");
  }
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("PORT must be an integer between 0 and 65535");
  }

  const flow = new PrintOrderFlow(new RenderService(servicesUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? join(process.cwd(), ".local", "blob-cache"),
    maxBytes: 64 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 201, reservedRpcTasks: 0 },
  });
  const controller = createOrderController(client, flow);

  async function closeDex(): Promise<void> {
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

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    const listening = once(controller, "listening");
    controller.listen(port, "127.0.0.1");
    await listening;
  } catch (error) {
    await closeDex();
    throw error;
  }

  const address = controller.address();
  if (address && typeof address !== "string") {
    console.log(`Order controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }

  function shutdown(): void {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    controller.close((error) => {
      if (error) {
        console.error(error);
        process.exitCode = 1;
      }
      closeDex().catch((failure: unknown) => {
        console.error(failure);
        process.exitCode = 1;
      });
    });
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
