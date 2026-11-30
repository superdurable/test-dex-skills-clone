import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ClientHolder } from "./client-holder.js";
import { SheetGradingFlow } from "./grading-flow.js";
import { MarkingSessionFlow } from "./marking-session-flow.js";
import { fixedScoreSheet, type ScoreSheet } from "./scoring-service.js";

export interface ApplicationOptions {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly scoreSheet?: ScoreSheet;
}

/** Wires the Flows, one Worker, and one Client. */
export async function startDexApplication(options: ApplicationOptions) {
  const clientHolder = new ClientHolder();
  const gradingFlow = new SheetGradingFlow(options.scoreSheet ?? fixedScoreSheet);
  const sessionFlow = new MarkingSessionFlow(clientHolder, gradingFlow);
  const registry = new Registry([sessionFlow, gradingFlow]);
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
  clientHolder.set(client);

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { sessionFlow, gradingFlow, client, stop };
}
