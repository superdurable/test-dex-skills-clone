import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AdoptionFlow } from "./adoption.js";
import { createController } from "./controller.js";
import { HomeVisitFlow } from "./home-visit.js";
import { VisitService } from "./visit-service.js";

function integerSetting(name: string, fallback: number, minimum: number, maximum: number) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

async function main() {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const service = new VisitService(serviceUrl);
  const port = integerSetting("PORT", 3000, 0, 65_535);
  const pollIntervalMs = integerSetting("POLL_INTERVAL_MS", 2_000, 100, 60_000);
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";

  let client: Client;
  const visit = new HomeVisitFlow(service, pollIntervalMs);
  const adoption = new AdoptionFlow(() => client, visit, pollIntervalMs);
  const registry = new Registry([visit, adoption]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex-cache",
    maxBytes: 64 * 1024 * 1024,
  });
  const worker = new Worker(registry, cache, {
    serverAddress, pull: { maxConcurrentTasks: 12, reservedRpcTasks: 4 },
  });
  client = new Client(registry, cache, { serverAddress });
  const controller = createController(client, adoption, visit);

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 15_000 });
    await new Promise<void>((resolve, reject) => {
      controller.once("error", reject);
      controller.listen(port, "127.0.0.1", () => {
        controller.off("error", reject);
        resolve();
      });
    });
    const address = controller.address();
    if (address && typeof address === "object") {
      console.log(`Shelter controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
    }
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      controller.close((error) => error ? reject(error) : resolve());
    });
  } finally {
    await worker.close();
    await client.close();
    cache.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
