import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { BudgetRevisionRoundFlow } from "./flow.js";
import { startController } from "./controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.CONTROLLER_PORT ?? 8080);

const flow = new BudgetRevisionRoundFlow();
const registry = new Registry([flow]);
const cacheDir = await mkdtemp(join(tmpdir(), "budget-revision-"));
const blobCache = openBlobCache({ directory: cacheDir, maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (error) {
  await worker.close();
  blobCache.close();
  throw error;
}
const client = new Client(registry, blobCache, { serverAddress });
const server = await startController(client, flow, port);
console.log(`controller listening on http://127.0.0.1:${port}, Dex at ${serverAddress}`);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  await rm(cacheDir, { recursive: true, force: true });
  process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
