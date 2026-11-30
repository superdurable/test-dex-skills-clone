import { mkdir } from "node:fs/promises";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { VisaServices } from "./services.js";
import { VisaApplication } from "./visa-application.js";

function integerSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services' base URL.");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = integerSetting("PORT", 3000, 0, 65_535);
const pollIntervalMs = integerSetting("DEX_POLL_INTERVAL_SECONDS", 60, 1, 3_600) * 1_000;
const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".dex/blob-cache";
await mkdir(cacheDirectory, { recursive: true });

const flow = new VisaApplication(new VisaServices(serviceUrl), pollIntervalMs);
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
const worker = new Worker(registry, blobCache, { serverAddress });
const client = new Client(registry, blobCache, { serverAddress });
const controller = createController(client, flow);

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    controller.once("error", reject);
    controller.listen(port, "127.0.0.1", resolve);
  });
} catch (error) {
  await worker.close();
  await client.close();
  blobCache.close();
  throw error;
}

const address = controller.address();
if (typeof address === "object" && address) {
  console.log(`Visa controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    controller.close();
    controller.closeAllConnections();
    void (async () => {
      try {
        await worker.close();
        await client.close();
      } finally {
        blobCache.close();
      }
    })().catch((error: unknown) => {
      console.error("Shutdown failed", error);
      process.exitCode = 1;
    });
  });
}
