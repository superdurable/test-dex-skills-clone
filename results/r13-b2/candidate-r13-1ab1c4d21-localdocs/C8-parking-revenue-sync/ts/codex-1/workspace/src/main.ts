import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { ParkingAgreement } from "./parking-agreement.js";
import { ParkingServices } from "./services.js";

async function main(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services base URL");
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache";
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT must be an integer from 0 to 65535");

  const flow = new ParkingAgreement(new ParkingServices(serviceUrl));
  const registry = new Registry([flow]);
  await mkdir(cacheDirectory, { recursive: true });
  const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const controller = createController(client, flow);

  async function close(): Promise<void> {
    if (controller.listening) await new Promise<void>((resolve) => controller.close(() => resolve()));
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
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
    const address = controller.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP controller address");
    console.log(`Parking agreement controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  } catch (error) {
    await close();
    throw error;
  }

  let stopping = false;
  function shutdown(): void {
    if (stopping) return;
    stopping = true;
    void close().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
