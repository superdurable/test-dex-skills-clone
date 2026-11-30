import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { WarehouseTransferFlow } from "./transfer-flow.ts";
import { fixedWarehouseService, type WarehouseService } from "./warehouse-service.ts";
import { TransferController } from "./controller.ts";

/** Wires Registry, Worker and Client once per process and returns the controller. */
export async function startApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
  warehouseService?: WarehouseService;
}) {
  const flow = new WarehouseTransferFlow(options.warehouseService ?? fixedWarehouseService);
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
  return {
    controller: new TransferController(client, flow),
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
