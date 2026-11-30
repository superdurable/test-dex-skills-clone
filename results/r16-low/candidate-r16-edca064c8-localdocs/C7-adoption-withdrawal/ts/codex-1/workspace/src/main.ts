import { mkdirSync } from "node:fs";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { AdoptionApplicationFlow } from "./adoption.js";
import { HomeVisitFlow } from "./home-visit.js";
import { ShelterController } from "./controller.js";
import { createControllerServer } from "./http.js";
import { VisitJobs } from "./visit-jobs.js";
import { VisitService } from "./visit-service.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the visit service base URL");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const cacheDirectory = process.env.DEX_CACHE_DIR ?? ".dex-cache";
const httpHost = process.env.HOST ?? "127.0.0.1";
const httpPort = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(httpPort) || httpPort < 0 || httpPort > 65_535) {
  throw new Error("PORT must be an integer between 0 and 65535");
}

const visitFlow = new HomeVisitFlow(new VisitService(serviceUrl));
const visits = new VisitJobs((): Client => client, visitFlow);
const adoptionFlow = new AdoptionApplicationFlow(visits);
const registry = new Registry([visitFlow, adoptionFlow]);
mkdirSync(cacheDirectory, { recursive: true });
const cache = openBlobCache({ directory: cacheDirectory, maxBytes: 128 * 1024 * 1024 });
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress, pull: { maxConcurrentTasks: 16, reservedRpcTasks: 4 },
});
const server = createControllerServer(new ShelterController(client, adoptionFlow, visits));

let shutdown: Promise<void> | undefined;
function stop(): Promise<void> {
  shutdown ??= (async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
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
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(httpPort, httpHost, resolve);
  });
  const address = server.address();
  console.log(`Shelter controller listening on ${httpHost}:${typeof address === "object" ? address?.port : address}`);
} catch (error) {
  await stop();
  throw error;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stop().catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}
