import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { AdoptionFlow } from "./adoption.js";
import { createController } from "./controller.js";
import { HomeVisitFlow } from "./home-visit.js";
import { VisitService } from "./visit-service.js";

const visitServiceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!visitServiceUrl) throw new Error("Set DEX_TEST_SERVICES_URL before starting the application");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid PORT");

const visits = new HomeVisitFlow(new VisitService(visitServiceUrl));
const applications = new AdoptionFlow((): Client => client, visits);
const registry = new Registry([applications, visits]);
const cache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache", maxBytes: 64 * 1024 * 1024 });
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { maxConcurrentTasks: 16, reservedRpcTasks: 4 },
});
const controller = createController(client, applications, visits);

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    controller.once("error", reject);
    controller.listen(port, "127.0.0.1", resolve);
  });
} catch (error) {
  await worker.close();
  await client.close();
  cache.close();
  throw error;
}

console.log(`Shelter controller listening on http://127.0.0.1:${port}`);

async function shutdown() {
  await new Promise<void>((resolve) => controller.close(() => resolve()));
  await worker.close();
  await client.close();
  cache.close();
}

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  shutdown().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

process.on("SIGINT", stop);
process.on("SIGTERM", stop);
