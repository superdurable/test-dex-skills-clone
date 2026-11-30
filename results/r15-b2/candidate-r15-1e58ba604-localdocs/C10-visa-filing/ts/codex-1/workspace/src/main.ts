import { mkdir } from "node:fs/promises";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { VisaController } from "./controller.js";
import { VisaServices } from "./services.js";
import { VisaApplicationFlow } from "./visa-flow.js";

function integerSetting(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

async function main(): Promise<void> {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services URL");

  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache";
  const port = integerSetting("PORT", 3000, 0, 65535);
  const pollIntervalMs = integerSetting("DEX_POLL_INTERVAL_MS", 60_000, 1_000, 300_000);

  const flow = new VisaApplicationFlow(new VisaServices(baseUrl), pollIntervalMs);
  const registry = new Registry([flow]);
  await mkdir(cacheDirectory, { recursive: true });
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  const client = new Client(registry, blobCache, { serverAddress });
  const server = new VisaController(client, flow).createServer();

  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= (async () => {
      server.close();
      server.closeAllConnections();
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          blobCache.close();
        }
      }
    })();
    return closing;
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP address missing");
    console.log(`Visa controller on http://127.0.0.1:${address.port} (PID ${process.pid})`);
    const shutdown = () => {
      close().catch((error: unknown) => {
        console.error("Shutdown failed", error);
        process.exitCode = 1;
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
