import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { PrescriptionRefillFlow } from "./refill-flow.js";
import { SmsGateway } from "./sms.js";

async function main(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided SMS service base URL");

  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid PORT");

  const flow = new PrescriptionRefillFlow(new SmsGateway(serviceUrl));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex/cache", maxBytes: 64 * 1024 ** 2 });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 8, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const server = createController(client, flow);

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
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    await closeDex();
    throw error;
  }

  function requestShutdown(): void {
    process.off("SIGINT", requestShutdown);
    process.off("SIGTERM", requestShutdown);
    server.close((error) => {
      if (error) {
        console.error("Controller shutdown failed", error.message);
        process.exitCode = 1;
      }
      closeDex().catch((failure: unknown) => {
        console.error("Dex shutdown failed", failure);
        process.exitCode = 1;
      });
    });
  }

  process.on("SIGINT", requestShutdown);
  process.on("SIGTERM", requestShutdown);
  console.log(`Refill controller listening on http://127.0.0.1:${port}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
