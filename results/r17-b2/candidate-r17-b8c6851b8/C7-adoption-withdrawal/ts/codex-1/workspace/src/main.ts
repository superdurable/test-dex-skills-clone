import { mkdirSync } from "node:fs";
import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AdoptionFlow } from "./adoption.js";
import { createController } from "./controller.js";
import { HomeVisitFlow } from "./home-visit.js";
import { VisitService } from "./visit-service.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const cacheDirectory = process.env.DEX_BLOB_CACHE_DIR ?? ".dex-local/cache";
const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("PORT is invalid");

const visits = new HomeVisitFlow(new VisitService(serviceUrl));
let client: Client;
const adoptions = new AdoptionFlow({ get: () => client }, visits);
const registry = new Registry([adoptions, visits]);

mkdirSync(cacheDirectory, { recursive: true });
const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 * 1024 * 1024 });
client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { maxConcurrentTasks: 16, reservedRpcTasks: 4 },
});
const server = createController(client, adoptions, visits);

let shutdown: Promise<void> | undefined;
function stop(): Promise<void> {
  shutdown ??= (async () => {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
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
  })();
  return shutdown;
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  server.listen(port, host);
  await once(server, "listening");
  const address = server.address();
  console.log(`Shelter controller listening on ${host}:${typeof address === "object" ? address?.port : port}`);
} catch (error) {
  await stop();
  throw error;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    stop().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
