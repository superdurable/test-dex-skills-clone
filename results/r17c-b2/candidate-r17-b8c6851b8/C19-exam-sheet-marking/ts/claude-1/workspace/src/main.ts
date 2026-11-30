import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createHttpController, MarkingController } from "./controller.js";
import { GradingFlow } from "./grading-flow.js";
import { SessionFlow } from "./session-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const scoringUrl = process.env.DEX_TEST_SERVICES_URL;
if (!scoringUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
const port = Number(process.env.PORT ?? 8080);

let client: Client | undefined;
const gradingFlow = new GradingFlow(scoringUrl);
const sessionFlow = new SessionFlow(() => client!, gradingFlow);
const registry = new Registry([sessionFlow, gradingFlow]);
const blobCache = openBlobCache({
  directory: process.env.BLOB_CACHE_DIR ?? (await mkdtemp(join(tmpdir(), "marking-blobs-"))),
  maxBytes: 1 << 29,
});
const worker = new Worker(registry, blobCache, {
  serverAddress,
  pull: { maxConcurrentTasks: 256, reservedRpcTasks: 16 },
});
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (failure) {
  await worker.close();
  blobCache.close();
  throw failure;
}
client = new Client(registry, blobCache, { serverAddress });

const server = createHttpController(new MarkingController(client, sessionFlow, gradingFlow));
server.listen(port, "127.0.0.1", () => console.log(`controller listening on ${port}`));

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client!.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
