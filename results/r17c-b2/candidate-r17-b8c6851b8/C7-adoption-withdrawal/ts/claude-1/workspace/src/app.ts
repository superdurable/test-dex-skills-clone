import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AdoptionApplicationFlow, type Deps } from "./application-flow.js";
import { HomeVisitFlow } from "./visit-flow.js";

export async function startDexApplication(serverAddress: string, blobCacheDirectory: string) {
  let deps: Deps | undefined;
  const get = () => deps!;
  const application = new AdoptionApplicationFlow(get);
  const visits = new HomeVisitFlow(get);
  const registry = new Registry([application, visits]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 30 });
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
  deps = { client, visits, application };
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { application, visits, client, worker, stop };
}
