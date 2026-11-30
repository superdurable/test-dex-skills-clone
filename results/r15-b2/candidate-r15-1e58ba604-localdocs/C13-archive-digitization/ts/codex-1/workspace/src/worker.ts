import { Worker } from "@superdurable/dex";
import { openRuntime } from "./runtime.js";
import { BoxServices } from "./services.js";

async function main(): Promise<void> {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the box services base URL");
  const { registry, cache, client, serverAddress } = openRuntime(new BoxServices(baseUrl));
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 2, stopDrainTimeoutMs: 5_000 },
  });
  try {
    const shutdown = new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Archive Worker ready (PID ${process.pid}, Dex ${serverAddress})`);
    await shutdown;
  } finally {
    try {
      await worker.close();
    } finally {
      await client.close();
      cache.close();
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
