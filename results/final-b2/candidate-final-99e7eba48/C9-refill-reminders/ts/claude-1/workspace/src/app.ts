import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ReminderController } from "./controller.js";
import { PrescriptionReminderFlow } from "./reminder-flow.js";
import { fixedSmsGateway, SmsGateway } from "./services.js";

export async function startReminderApplication(
  serverAddress: string,
  blobCacheDirectory: string,
  sms: SmsGateway = fixedSmsGateway,
) {
  const flow = new PrescriptionReminderFlow(sms);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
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
  const controller = new ReminderController(client, flow);
  return {
    controller,
    client,
    flow,
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
