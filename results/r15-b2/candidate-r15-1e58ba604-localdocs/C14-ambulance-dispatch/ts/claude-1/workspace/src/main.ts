import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { IncidentController } from "./controller.js";
import { IncidentFlow } from "./incident-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const port = Number(process.env.PORT ?? 8080);

const flow = new IncidentFlow();
const registry = new Registry([flow]);
const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "dispatch-blob-")), maxBytes: 256 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
} catch (e) {
  await worker.close();
  blobCache.close();
  throw e;
}
const client = new Client(registry, blobCache, { serverAddress });
const server = new IncidentController(client, flow).listen(port);
console.log(`controller listening on :${port}, dex ${serverAddress}`);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  await worker.close();
  await client.close();
  blobCache.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
