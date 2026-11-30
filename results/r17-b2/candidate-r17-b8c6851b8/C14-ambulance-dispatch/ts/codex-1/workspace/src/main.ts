import { mkdirSync } from "node:fs";
import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { AmbulanceDispatch } from "./incident.js";
import { EmergencyServices } from "./services.js";

async function main(): Promise<void> {
  const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!servicesUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
  const url = new URL(servicesUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("DEX_TEST_SERVICES_URL must be an HTTP URL");
  }

  const port = Number(process.env.PORT ?? 3000);
  const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
  const directory = process.env.DEX_BLOB_CACHE_DIR ?? ".dispatch-cache";
  mkdirSync(directory, { recursive: true });

  const flow = new AmbulanceDispatch(new EmergencyServices(url.toString()));
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, {
    serverAddress,
    pull: { maxConcurrentTasks: 16, reservedRpcTasks: 0 },
  });
  const client = new Client(registry, cache, { serverAddress });
  const controller = createController(client, flow);

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    controller.listen(port, "127.0.0.1");
    await once(controller, "listening");
    const address = controller.address();
    console.log(`Ambulance controller PID ${process.pid} listening at http://127.0.0.1:${typeof address === "object" && address ? address.port : port}`);

    await new Promise<void>(resolve => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolve();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
  } finally {
    if (controller.listening) {
      await new Promise<void>((resolve, reject) =>
        controller.close(error => error ? reject(error) : resolve()),
      );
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

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
