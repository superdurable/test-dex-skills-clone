import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { RefillReminderController } from "./controller.js";
import { fakeSmsGateway, type SmsGateway } from "./external.js";
import { RefillReminderFlow } from "./reminder-flow.js";

export async function startApplication(serverAddress: string, blobCacheDirectory: string, gateway: SmsGateway = fakeSmsGateway) {
  const flow = new RefillReminderFlow(gateway);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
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
  return {
    flow, client,
    controller: new RefillReminderController(client, flow),
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
