import { Worker } from "@superdurable/dex";
import { dexRuntime } from "./runtime.js";

async function main(): Promise<void> {
  const { registry, cache, serverAddress } = dexRuntime("worker");
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 8, reservedRpcTasks: 2 },
  });
  const stop = () => {
    void worker.close().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  try {
    const running = worker.run();
    // Preserve a startup failure even if it happens before registration.
    await Promise.race([worker.waitPullRegistered({ timeoutMs: 30_000 }), running]);
    if (worker.pullRegistrationState().isReady) {
      console.log(`Digitization worker ready on ${serverAddress} (PID ${process.pid})`);
    }
    await running;
  } finally {
    await worker.close();
    cache.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
