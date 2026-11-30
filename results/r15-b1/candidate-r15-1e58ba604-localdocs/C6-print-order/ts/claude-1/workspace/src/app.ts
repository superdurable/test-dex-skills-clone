import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { OrderFlow } from "./order-flow.js";

export async function startApplication(serverAddress: string, renderServiceUrl: string) {
  const orderFlow = new OrderFlow(renderServiceUrl);
  const registry = new Registry([orderFlow]);
  const blobCache = openBlobCache({
    directory: mkdtempSync(join(tmpdir(), "print-orders-")), maxBytes: 256 << 20,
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
  return { orderFlow, client, stop };
}
