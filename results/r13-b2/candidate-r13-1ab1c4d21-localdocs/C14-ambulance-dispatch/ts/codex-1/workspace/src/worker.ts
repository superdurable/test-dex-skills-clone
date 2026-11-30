import { Worker } from "@superdurable/dex";
import { openDispatchCache, registerDispatch, serverAddress } from "./dex.js";
import { DispatchServices } from "./services.js";

async function main() {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided services URL");
  const { registry } = registerDispatch(new DispatchServices(servicesUrl));
  const cache = openDispatchCache();
  const worker = new Worker(registry, cache, { serverAddress, pull: { maxConcurrentTasks: 8 } });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Ambulance dispatch Worker ready at ${serverAddress}`);
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } finally {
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
