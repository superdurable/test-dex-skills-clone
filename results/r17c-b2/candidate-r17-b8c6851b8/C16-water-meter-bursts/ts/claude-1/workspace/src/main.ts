import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeterController } from "./controller.js";
import { MeterReadingsFlow } from "./meter-flow.js";

export async function startApplication(serverAddress: string) {
  const flow = new MeterReadingsFlow();
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "meters-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  const client = new Client(registry, blobCache, { serverAddress });
  return {
    controller: new MeterController(client, flow),
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}

// Demo: a burst of 50 readings for one meter, including resends, then show progress.
if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
  const meter = `M-${process.argv[2] ?? Date.now()}`;
  const readings = Array.from({ length: 50 }, (_, i) => ({ meterId: meter, sequence: i + 1, volumeLiters: 1.5 + i }));
  const results: string[] = [];
  for (const r of [...readings, ...readings.slice(0, 5)]) results.push(await app.controller.ingest(r)); // arrival order
  console.log("ingest:", results.reduce((m: any, r) => ((m[r] = (m[r] ?? 0) + 1), m), {}));
  for (let i = 0; i < 30; i++) {
    console.log("progress", await app.controller.progress(meter));
    await new Promise((r) => setTimeout(r, 500));
  }
  await app.stop();
}
