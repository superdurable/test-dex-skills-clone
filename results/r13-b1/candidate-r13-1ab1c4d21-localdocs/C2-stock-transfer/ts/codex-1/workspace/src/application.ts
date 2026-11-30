import { once } from "node:events";
import { Client, openBlobCache, Registry, Worker } from "@superdurable/dex";
import { createTransferController } from "./controller.js";
import { Warehouse } from "./warehouse.js";
import { WarehouseTransferFlow } from "./warehouse-transfer-flow.js";
import type { RetryWindows } from "./warehouse-transfer-flow.js";

export async function startApplication(options: {
  warehouseUrl: URL;
  serverAddress: string;
  blobCacheDirectory: string;
  port: number;
  retryWindows?: RetryWindows;
}) {
  const flow = new WarehouseTransferFlow(new Warehouse(options.warehouseUrl), options.retryWindows);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const connection = { serverAddress: options.serverAddress };
  const worker = new Worker(registry, blobCache, connection);
  const client = new Client(registry, blobCache, connection);
  const server = createTransferController(client, flow);

  async function stop(): Promise<void> {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          blobCache.close();
        }
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    server.listen(options.port, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Controller has no TCP address");
    return { url: `http://127.0.0.1:${address.port}`, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
