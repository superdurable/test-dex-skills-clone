import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TransferController } from "./controller.js";
import { TransferFlow, type RetryBudget } from "./transfer-flow.js";
import { stubWarehouseApi, type WarehouseApi } from "./warehouse.js";

export async function startApplication(options: {
  serverAddress: string; blobCacheDirectory: string; warehouse?: WarehouseApi; retryBudget?: RetryBudget;
}) {
  const flow = new TransferFlow(options.warehouse ?? stubWarehouseApi, options.retryBudget);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress: options.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress: options.serverAddress });
  const controller = new TransferController(client, flow);
  return {
    controller,
    stop: async () => { await worker.close(); await client.close(); blobCache.close(); },
  };
}
