import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { fakeNotifier, fakePortal, type ConsulatePortal, type Notifier } from "./services.js";
import { ClientHolder, VisaApplicationFlow } from "./visa-application-flow.js";

export interface ApplicationConfig {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly portal?: ConsulatePortal;
  readonly notifier?: Notifier;
}

/** Builds the Registry, Worker, and Client once per process. */
export async function startDexApplication(config: ApplicationConfig) {
  const clientHolder = new ClientHolder();
  const flow = new VisaApplicationFlow({
    portal: config.portal ?? fakePortal,
    notifier: config.notifier ?? fakeNotifier,
    clientHolder,
  });
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: config.blobCacheDirectory, maxBytes: 1 << 28 });
  const worker = new Worker(registry, blobCache, { serverAddress: config.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress: config.serverAddress });
  clientHolder.set(client, flow);

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { flow, client, stop };
}
