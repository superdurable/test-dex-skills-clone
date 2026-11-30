import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { Directory } from "./directory.js";
import { TranslationJobFlow } from "./translation-job-flow.js";
import { VendorAccountFlow } from "./vendor-account-flow.js";

/** Builds the one Registry, Worker and Client of this process and wires the Flows together. */
export async function startApplication(serverAddress: string, blobCacheDirectory: string) {
  const directory = new Directory();
  const accountFlow = new VendorAccountFlow(directory);
  const jobFlow = new TranslationJobFlow(directory);
  const registry = new Registry([accountFlow, jobFlow]);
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
  directory.set(client, accountFlow, jobFlow);

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { directory, client, accountFlow, jobFlow, stop };
}
