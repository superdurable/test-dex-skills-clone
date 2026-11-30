import { resolve } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { Agent } from "undici";
import { createControllerServer, MarkingController } from "./controller.js";
import { SheetGradingFlow } from "./grading.js";
import { HOUR_MS } from "./model.js";
import { MarkingSessionFlow } from "./session.js";

const serviceBase = process.env.DEX_TEST_SERVICES_URL;
if (!serviceBase) throw new Error("DEX_TEST_SERVICES_URL is required");
const scoringUrl = new URL("scoring/scores", serviceBase.replace(/\/?$/, "/"));
if (!["http:", "https:"].includes(scoringUrl.protocol)) {
  throw new Error("DEX_TEST_SERVICES_URL must use HTTP or HTTPS");
}

const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");

const scoringTransport = new Agent({
  headersTimeout: HOUR_MS + 60_000,
  bodyTimeout: HOUR_MS + 60_000,
});
const grading = new SheetGradingFlow(scoringUrl, scoringTransport);
let client: Client;
const marking = new MarkingSessionFlow({ getClient: () => client }, grading);
const registry = new Registry([marking, grading]);
const cache = openBlobCache({
  directory: resolve(process.env.DEX_BLOB_CACHE_DIR ?? ".dex-local/blob-cache"),
  maxBytes: 128 * 1024 * 1024,
});
client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, { serverAddress, pull: { reservedRpcTasks: 4 } });
const server = createControllerServer(new MarkingController(client, marking));

let shuttingDown: Promise<void> | undefined;

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  console.log(`Marking controller listening at http://127.0.0.1:${port} (PID ${process.pid})`);
} catch (error) {
  await shutdown();
  throw error;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown().catch((error: unknown) => {
      console.error("Shutdown failed", error);
      process.exitCode = 1;
    });
  });
}

function shutdown(): Promise<void> {
  return shuttingDown ??= (async () => {
    if (server.listening) await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    try {
      await worker.close();
    } finally {
      await client.close();
      await scoringTransport.destroy();
      cache.close();
    }
  })();
}
