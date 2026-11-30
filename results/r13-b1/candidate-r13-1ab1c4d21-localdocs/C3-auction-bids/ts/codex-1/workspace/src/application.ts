import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { LotAuction } from "./auction.js";
import { AuctionController } from "./controller.js";

export interface ApplicationOptions {
  readonly serverAddress: string;
  readonly cacheDirectory: string;
  readonly runWorker?: boolean;
  readonly inactivityMs?: number;
}

export async function openAuctionApplication(options: ApplicationOptions) {
  const flow = new LotAuction();
  const registry = new Registry([flow]);
  await mkdir(options.cacheDirectory, { recursive: true });
  const directory = await mkdtemp(join(options.cacheDirectory, "auction-"));
  const connection = { serverAddress: options.serverAddress };
  let blobCache: ReturnType<typeof openBlobCache> | undefined;
  let client: Client | undefined;
  let worker: Worker | undefined;

  async function close(): Promise<void> {
    try {
      await worker?.close();
    } finally {
      try {
        await client?.close();
      } finally {
        blobCache?.close();
        await rm(directory, { recursive: true, force: true });
      }
    }
  }

  try {
    blobCache = openBlobCache({ directory, maxBytes: 64 * 1024 * 1024 });
    client = new Client(registry, blobCache, connection);
    const controller = new AuctionController(client, flow, options.inactivityMs);
    if (options.runWorker) {
      worker = new Worker(registry, blobCache, connection);
      await worker.start();
      await worker.waitPullRegistered({ timeoutMs: 30_000 });
    }
    return { controller, client, close };
  } catch (error) {
    await close();
    throw error;
  }
}
