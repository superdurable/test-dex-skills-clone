import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";

import { AgreementController } from "./controller.js";
import { ParkingExportFlow } from "./flow.js";
import type { MeterTakings, TreasuryLedger } from "./services.js";

export async function startParkingExportApplication(options: {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly meters: MeterTakings;
  readonly ledger: TreasuryLedger;
}) {
  const flow = new ParkingExportFlow(options.meters, options.ledger);
  const registry = new Registry([flow]);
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
  const controller = new AgreementController(client, flow);

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { controller, client, flow, stop };
}
