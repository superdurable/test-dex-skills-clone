import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createOrdersController } from "./controller.js";
import { PrintOrder } from "./print-order.js";
import { RenderService } from "./render-service.js";

async function main() {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) {
    throw new Error("DEX_TEST_SERVICES_URL is required");
  }
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "3000");
  const flow = new PrintOrder(new RenderService(baseUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 128 * 1024 * 1024,
  });
  const client = new Client(registry, cache, { serverAddress });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 201, reservedRpcTasks: 0 },
  });
  const controller = createOrdersController(client, flow);

  async function closeDex() {
    await worker.close();
    await client.close();
    cache.close();
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      controller.once("error", reject);
      controller.listen(port, "127.0.0.1", () => {
        controller.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await closeDex();
    throw error;
  }

  console.log(`Print order controller (PID ${process.pid}) listening on ${JSON.stringify(controller.address())}`);
  function stop() {
    controller.close(() => {
      void closeDex().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
