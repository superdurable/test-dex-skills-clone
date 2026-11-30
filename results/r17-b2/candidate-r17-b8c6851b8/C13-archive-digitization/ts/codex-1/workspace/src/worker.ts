import { Worker } from "@superdurable/dex";
import { openRuntime, serverAddress } from "./runtime.js";
import { BoxServices } from "./services.js";

async function main() {
  const baseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!baseUrl) throw new Error("Set DEX_TEST_SERVICES_URL before starting the worker");
  const runtime = await openRuntime(new BoxServices(baseUrl));
  const worker = new Worker(runtime.registry, runtime.cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 4, reservedRpcTasks: 1 },
    flowDefinitionPaths: process.env.DEX_FLOW_DEFINITION ? [process.env.DEX_FLOW_DEFINITION] : [],
  });

  const shutdown = new AbortController();
  const onSignal = () => shutdown.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    console.log(`Archive worker ready (PID ${process.pid})`);
    if (!shutdown.signal.aborted) {
      await new Promise<void>((resolve) => {
        shutdown.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      await worker.close();
    } finally {
      await runtime.close();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
