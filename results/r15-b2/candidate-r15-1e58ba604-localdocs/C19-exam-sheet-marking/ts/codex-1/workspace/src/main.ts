import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { makeController } from "./controller.js";
import { GradingJob } from "./grading-job.js";
import { MarkingSession } from "./marking-session.js";
import { ScoringService } from "./scoring-service.js";

const servicesUrl = process.env.DEX_TEST_SERVICES_URL;
if (!servicesUrl) throw new Error("Set DEX_TEST_SERVICES_URL to the scoring service base URL.");

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);
const scoring = new ScoringService(servicesUrl);
const gradingJob = new GradingJob(scoring);
const markingSession = new MarkingSession((): Client => client, gradingJob);
const registry = new Registry([markingSession, gradingJob]);
const blobCache = openBlobCache({ directory: process.env.DEX_BLOB_CACHE_DIR ?? ".local/blob-cache", maxBytes: 64 << 20 });
const worker = new Worker(registry, blobCache, {
  serverAddress,
  pull: { maxConcurrentTasks: 32, reservedRpcTasks: 4 },
});
const client = new Client(registry, blobCache, { serverAddress });
const http = makeController(client, markingSession);
let shutdown: Promise<void> | undefined;

function stop() {
  return shutdown ??= (async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    try {
      await worker.close();
    } finally {
      try {
        await client.close();
      } finally {
        blobCache.close();
      }
    }
  })();
}

try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  http.listen(port, "127.0.0.1");
  await once(http, "listening");
  console.log(`Marking controller listening at http://127.0.0.1:${(http.address() as { port: number }).port} (PID ${process.pid})`);
  const onSignal = () => stop().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
} catch (error) {
  await stop();
  throw error;
}
