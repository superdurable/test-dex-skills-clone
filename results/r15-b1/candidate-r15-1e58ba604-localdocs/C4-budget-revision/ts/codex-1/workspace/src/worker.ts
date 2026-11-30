import { Worker } from "@superdurable/dex";
import { createRegistry, openCache, serverAddress } from "./registry.js";

async function run(): Promise<void> {
  const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided service base URL");
  const baseUrl = new URL(serviceUrl);
  if (!["http:", "https:"].includes(baseUrl.protocol)) {
    throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
  }
  const maxConcurrentTasks = Number(process.env.DEX_WORKER_SLOTS ?? "1001");
  if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 3) {
    throw new Error("DEX_WORKER_SLOTS must be an integer of at least 3");
  }

  const { registry } = createRegistry(baseUrl);
  const cache = openCache("worker");
  try {
    const worker = new Worker(registry, cache, {
      serverAddress,
      pull: { maxConcurrentTasks, minOpenSlots: 2, reservedRpcTasks: 1 },
    });
    const stop = new AbortController();
    const shutdown = () => stop.abort();
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    try {
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
      console.log(`Budget Worker ready on Dex ${serverAddress} (PID ${process.pid})`);
      if (!stop.signal.aborted) {
        await new Promise<void>((resolve) =>
          stop.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      }
    } finally {
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      await worker.close();
    }
  } finally {
    cache.close();
  }
}

await run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
