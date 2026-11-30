import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createControllerServer, MeterController } from "./controller.js";
import { WaterMeterReadings } from "./meter-flow.js";
import { MeterServices } from "./services.js";

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the base URL of the provided services");
  const base = new URL(servicesUrl.endsWith("/") ? servicesUrl : `${servicesUrl}/`);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
  }

  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid PORT");

  const flow = new WaterMeterReadings(new MeterServices(base));
  const registry = new Registry([flow]);
  const cache = openBlobCache({
    directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache",
    maxBytes: 64 * 1024 * 1024,
  });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 32, reservedRpcTasks: 4, minOpenSlots: 8 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const shutdown = new AbortController();
  const server = createControllerServer(new MeterController(client, flow, shutdown.signal));

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    server.listen(port, process.env.HOST ?? "127.0.0.1");
    await once(server, "listening");
    console.log("Meter controller listening", server.address());
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } finally {
    shutdown.abort();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
