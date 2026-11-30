import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { IncidentFlow } from "./incident-flow.js";
import { IncidentController } from "./controller.js";

export async function startApplication(serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801") {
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
  const controller = new IncidentController(client, flow);
  return {
    controller,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
