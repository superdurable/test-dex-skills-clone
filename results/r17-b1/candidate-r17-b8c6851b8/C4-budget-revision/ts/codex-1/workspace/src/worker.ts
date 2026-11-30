import { once } from "node:events";
import { Worker } from "@superdurable/dex";
import { createDexRuntime, serverAddress } from "./dex.js";
import { BudgetServices } from "./services.js";

async function runWorker(): Promise<void> {
  const maxConcurrentTasks = Number(process.env.DEX_WORKER_CONCURRENCY ?? 1000);
  if (!Number.isSafeInteger(maxConcurrentTasks) || maxConcurrentTasks < 1) {
    throw new Error("DEX_WORKER_CONCURRENCY must be a positive integer.");
  }
  const service = new BudgetServices(process.env.DEX_TEST_SERVICES_URL);
  const runtime = createDexRuntime(service);
  const worker = new Worker(runtime.registry, runtime.cache, {
    serverAddress,
    pull: { maxConcurrentTasks, minOpenSlots: 1, reservedRpcTasks: 0 },
  });
  const shutdown = new AbortController();
  const onSignal = () => shutdown.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Budget worker ready at ${serverAddress} (PID ${process.pid})`);
    if (!shutdown.signal.aborted) {
      await once(shutdown.signal, "abort");
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    try {
      await worker.close();
    } finally {
      runtime.closeCache();
    }
  }
}

runWorker().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
