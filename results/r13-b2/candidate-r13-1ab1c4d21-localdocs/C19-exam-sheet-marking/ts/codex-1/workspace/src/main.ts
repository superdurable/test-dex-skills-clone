import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { MarkingController } from "./controller.js";
import { GradingJobFlow } from "./grading.js";
import { ScoringService } from "./scoring.js";
import { MarkingSessionFlow } from "./session.js";

const serviceUrl = process.env.DEX_TEST_SERVICES_URL;
if (!serviceUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the provided scoring service");
const serverAddress = process.env.DEX_SERVER_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PORT");

const scoring = new ScoringService(serviceUrl);
const grading = new GradingJobFlow(scoring);
const sessions = new MarkingSessionFlow((): Client => client, grading);
const registry = new Registry([sessions, grading]);
const cache = openBlobCache({
  directory: process.env.DEX_BLOB_CACHE_DIR ?? ".dex-cache",
  maxBytes: 256 * 1024 * 1024,
});
const client = new Client(registry, cache, { serverAddress });
const worker = new Worker(registry, cache, {
  serverAddress,
  pull: { maxConcurrentTasks: 48, minOpenSlots: 16, reservedRpcTasks: 4, stopDrainTimeoutMs: 5_000 },
});
const server = new MarkingController(client, sessions).server();

async function stop(): Promise<void> {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
  await worker.close();
  await client.close();
  cache.close();
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address && typeof address === "object") {
    console.log(`Marking controller listening on http://127.0.0.1:${address.port} (PID ${process.pid})`);
  }
} catch (error) {
  await stop();
  throw error;
}

const shutdown = () => {
  stop().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
