import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { PrescriptionReminderFlow } from "./flow.js";
import { HttpSmsGateway, type SmsSender } from "./sms.js";

export async function startApp(opts: { serverAddress: string; blobDir: string; smsBaseUrl: string; sms?: SmsSender }) {
  let client: Client | undefined;
  const flow = new PrescriptionReminderFlow(opts.sms ?? new HttpSmsGateway(opts.smsBaseUrl), () => {
    if (!client) throw new Error("client not ready");
    return client;
  });
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: opts.blobDir, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress: opts.serverAddress });
  try {
    client = new Client(registry, blobCache, { serverAddress: opts.serverAddress });
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) {
    await worker.close();
    await client?.close();
    blobCache.close();
    throw e;
  }
  const c = client;
  return {
    flow, client: c,
    async stop() { await worker.close(); await c.close(); blobCache.close(); },
  };
}
