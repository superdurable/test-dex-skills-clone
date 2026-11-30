import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Worker, openBlobCache } from "@superdurable/dex";
import { migrationRuntime } from "./runtime.js";

async function main(): Promise<void> {
  const { registry, serverAddress, dataDirectory, spoolDirectory } = migrationRuntime();
  await mkdir(spoolDirectory, { recursive: true, mode: 0o700 });
  const cache = openBlobCache({ directory: resolve(dataDirectory, "worker-cache"), maxBytes: 32 * 1024 ** 2 });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 8 },
  });
  let shutdown: (() => void) | undefined;
  const stop = new Promise<void>((resolveStop) => { shutdown = resolveStop; });
  const onSignal = () => shutdown?.();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Catalog migration worker ready (PID ${process.pid}, Dex ${serverAddress})`);
    await stop;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      await worker.close();
    } finally {
      cache.close();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
