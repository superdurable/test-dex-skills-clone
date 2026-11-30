import { mkdirSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { TravelConversation } from "./conversation.js";
import { Transcript } from "./history.js";
import { TravelServices } from "./services.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("DEX_TEST_SERVICES_URL is required");
const baseUrl = new URL(serviceUrl);
if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("Invalid travel service URL");

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const dataDir = resolve(process.env.TRAVEL_DATA_DIR ?? ".local/application");
const port = Number(process.env.TRAVEL_PORT ?? "4400");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid TRAVEL_PORT");

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const transcript = new Transcript(resolve(dataDir, "transcript.sqlite"));
const flow = new TravelConversation(new TravelServices(baseUrl.href.replace(/\/$/, "")), transcript);
const registry = new Registry([flow]);
const cache = openBlobCache({ directory: resolve(dataDir, "blob-cache"), maxBytes: 64 * 1024 * 1024 });
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress, pull: { maxConcurrentTasks: 12, reservedRpcTasks: 2 },
});
const controller = createController(client, flow, transcript);

let shutdown: Promise<void> | undefined;
function stop(): Promise<void> {
  shutdown ??= (async () => {
    if (controller.listening) {
      await new Promise<void>((done, fail) => controller.close(error => error ? fail(error) : done()));
    }
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        cache.close();
        transcript.close();
      }
    }
  })();
  return shutdown;
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  controller.listen(port, "127.0.0.1");
  await once(controller, "listening");
  console.log(`Travel controller listening at http://127.0.0.1:${port} (PID ${process.pid})`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stop().catch(error => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  await stop();
}
