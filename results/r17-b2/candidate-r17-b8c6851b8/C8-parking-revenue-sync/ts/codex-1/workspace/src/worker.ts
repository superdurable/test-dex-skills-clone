import { Worker, openBlobCache } from "@superdurable/dex";
import { createRegistry, dexAddress } from "./registry.js";

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) {
    throw new Error("Set DEX_TEST_SERVICES_URL to the parking services base URL");
  }

  const { registry } = createRegistry(servicesUrl);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex-cache/worker",
    maxBytes: 64 * 1024 ** 2,
  });
  let worker: Worker | undefined;
  let onStop!: () => void;
  const stopping = new Promise<void>((resolve) => { onStop = resolve; });
  process.once("SIGINT", onStop);
  process.once("SIGTERM", onStop);
  try {
    const serverAddress = dexAddress();
    worker = new Worker(registry, cache, {
      serverAddress,
      pull: { maxConcurrentTasks: 32, reservedRpcTasks: 2 },
    });
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Parking treasury Worker ready at ${serverAddress} (PID ${process.pid})`);
    await stopping;
  } finally {
    try {
      await worker?.close();
    } finally {
      cache.close();
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
