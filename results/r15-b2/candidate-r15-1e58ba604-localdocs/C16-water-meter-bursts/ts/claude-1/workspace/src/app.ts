import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { MeterReadingsFlow } from "./meter-flow.js";
import { MeterController } from "./controller.js";
import { httpServices } from "./services.js";

/** Wires one Registry, BlobCache, Worker and Client, and returns the controller. */
export async function startApplication(serverAddress: string, servicesUrl: string) {
  const flow = new MeterReadingsFlow(httpServices(servicesUrl));
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "meter-cache-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = new MeterController(client, flow);
  return {
    controller,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
