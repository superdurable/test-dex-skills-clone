import { Worker } from "@superdurable/dex";
import { createRuntime } from "./runtime.js";

async function main(): Promise<void> {
  const runtime = createRuntime(true);
  const { registry, blobCache, serverAddress } = runtime;
  const worker = new Worker(registry, blobCache, {
    serverAddress,
    pull: { maxConcurrentTasks: 32 },
  });

  let stop!: () => void;
  const stopping = new Promise<void>((resolve) => { stop = resolve; });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Ambulance dispatch worker ready at ${serverAddress}`);
    await stopping;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      await worker.close();
    } finally {
      runtime.closeCache();
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
