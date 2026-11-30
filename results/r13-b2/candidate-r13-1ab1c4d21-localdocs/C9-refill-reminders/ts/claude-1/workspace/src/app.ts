import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { PrescriptionReminderFlow } from "./flow.ts";

export async function startDexApplication(serverAddress: string, smsBaseUrl: string, blobCacheDirectory: string) {
  const flow = new PrescriptionReminderFlow({ baseUrl: smsBaseUrl });
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) { await worker.close(); blobCache.close(); throw e; }
  const client = new Client(registry, blobCache, { serverAddress });
  return {
    flow, client, worker,
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}
