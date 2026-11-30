import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AuctionFlow } from "./auction-flow.js";
import { AuctionController } from "./controller.js";

interface ApplicationOptions {
  readonly serverAddress: string;
  readonly cacheDirectory: string;
  readonly runWorker: boolean;
  readonly flow?: AuctionFlow;
}

export async function openAuctionApplication(options: ApplicationOptions) {
  const flow = options.flow ?? new AuctionFlow();
  const registry = new Registry([flow]);
  const cache = openBlobCache({ directory: options.cacheDirectory, maxBytes: 64 << 20 });
  const dexOptions = { serverAddress: options.serverAddress };
  let client: Client | undefined;
  let worker: Worker | undefined;

  async function close(): Promise<void> {
    try {
      await worker?.close();
    } finally {
      try {
        await client?.close();
      } finally {
        cache.close();
      }
    }
  }

  try {
    client = new Client(registry, cache, dexOptions);
    if (options.runWorker) {
      worker = new Worker(registry, cache, dexOptions);
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    }
    return { controller: new AuctionController(client, flow), close };
  } catch (error) {
    await close();
    throw error;
  }
}
