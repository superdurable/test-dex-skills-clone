import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { VisaApplicationFlow } from "./visa-flow.js";
import { fixedServices, type Services } from "./services.js";

export async function startVisaApplication(options: {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly services?: Services;
}) {
  const visaFlow = new VisaApplicationFlow(options.services ?? fixedServices);
  const registry = new Registry([visaFlow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 << 20 });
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
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { visaFlow, client, stop };
}
