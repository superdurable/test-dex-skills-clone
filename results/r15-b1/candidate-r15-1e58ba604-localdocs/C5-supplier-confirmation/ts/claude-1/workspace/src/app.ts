import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PurchaseOrderFlow, type FulfilmentGateway } from "./purchase-order-flow.js";

export async function startDexApplication(serverAddress: string, gateway: FulfilmentGateway, cacheDir?: string) {
  const flow = new PurchaseOrderFlow(gateway);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({
    directory: cacheDir ?? (await mkdtemp(join(tmpdir(), "po-blobs-"))),
    maxBytes: 256 << 20,
  });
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
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { flow, client, stop };
}
