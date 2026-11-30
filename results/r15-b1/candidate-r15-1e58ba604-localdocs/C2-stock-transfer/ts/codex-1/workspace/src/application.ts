import { once } from "node:events";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { createController } from "./controller.js";
import { WarehouseTransferFlow } from "./transfer-flow.js";
import type { TransferRetries } from "./transfer-flow.js";
import { Warehouse } from "./warehouse.js";

interface ApplicationOptions {
  serverAddress: string;
  warehouseUrl: string;
  cacheDirectory: string;
  port: number;
  retries?: TransferRetries;
}

export async function startApplication(options: ApplicationOptions) {
  const warehouse = new Warehouse(options.warehouseUrl);
  const flow = new WarehouseTransferFlow(warehouse, options.retries);
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: options.cacheDirectory, maxBytes: 64 * 1024 * 1024 });
  const worker = new Worker(registry, cache, { serverAddress: options.serverAddress });
  const client = new Client(registry, cache, { serverAddress: options.serverAddress });
  const controller = createController(client, flow);

  async function close(): Promise<void> {
    try {
      if (controller.listening) {
        await new Promise<void>((resolve, reject) => {
          controller.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      try {
        await worker.close();
      } finally {
        try {
          await client.close();
        } finally {
          cache.close();
        }
      }
    }
  }

  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    controller.listen(options.port, "127.0.0.1");
    await once(controller, "listening");
  } catch (error) {
    await close();
    throw error;
  }
  return { controller, close };
}
