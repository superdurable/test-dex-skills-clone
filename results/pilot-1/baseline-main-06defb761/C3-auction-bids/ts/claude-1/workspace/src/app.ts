import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AuctionLotFlow } from "./lot-flow.js";

export interface AuctionApp {
  readonly lotFlow: AuctionLotFlow;
  readonly client: Client;
  stop(): Promise<void>;
}

/** Starts the Worker and the Client for the auction house. */
export async function startAuctionApp(serverAddress: string, blobCacheDirectory: string): Promise<AuctionApp> {
  const lotFlow = new AuctionLotFlow();
  const registry = new Registry([lotFlow]);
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

  // Call after the application stops admitting requests.
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { lotFlow, client, stop };
}
