import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { MeterFlow } from "./meter-flow.ts";
import type { ConsumptionService, LeakService } from "./services.ts";

export interface MeterProcess {
  readonly meterFlow: MeterFlow;
  readonly client: Client;
  stop(): Promise<void>;
}

/** Starts the Worker and the Client for the meter process against one Dex Server. */
export async function startMeterProcess(options: {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly consumption: ConsumptionService;
  readonly leaks: LeakService;
}): Promise<MeterProcess> {
  const meterFlow = new MeterFlow(options.consumption, options.leaks);
  const registry = new Registry([meterFlow]);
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
  return {
    meterFlow,
    client,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
