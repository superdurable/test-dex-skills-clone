import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createOrderController } from "./controller.js";
import { MAX_PHOTOS, PhotoPrintOrder, RenderService } from "./print-order.js";

async function main(): Promise<void> {
  const renderUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!renderUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the render service base URL.");

  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer from 1 through 65535.");
  }

  const flow = new PhotoPrintOrder(new RenderService(renderUrl));
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 64 * 1024 * 1024,
  });
  const client = new Client(registry, blobCache, { serverAddress });
  const slots = MAX_PHOTOS + 1;
  const worker = new Worker(registry, blobCache, {
    serverAddress,
    pull: { maxConcurrentTasks: slots, minOpenSlots: slots, reservedRpcTasks: 0 },
  });
  const controller = createOrderController(client, flow);

  async function closeDex(): Promise<void> {
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        blobCache.close();
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
  } catch (error) {
    await closeDex();
    throw error;
  }
  console.log(`Photo print controller listening on http://127.0.0.1:${port}`);

  let stopping = false;
  function shutdown(): void {
    if (stopping) return;
    stopping = true;
    controller.close(() => {
      closeDex().catch(reportFailure);
    });
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function reportFailure(error: unknown): void {
  console.error(error);
  process.exitCode = 1;
}

main().catch(reportFailure);
