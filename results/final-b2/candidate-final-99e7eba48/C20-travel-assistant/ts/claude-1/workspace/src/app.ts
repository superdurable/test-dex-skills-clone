// Process bootstrap: Registry, BlobCache, Worker, Client.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { TravelConversationFlow } from "./flow.js";
import type { TravelServices } from "./services.js";
import { FakeTravelServices } from "./services.js";
import { TravelController } from "./controller.js";

export interface TravelApp {
  readonly controller: TravelController;
  readonly services: TravelServices;
  stop(): Promise<void>;
}

export async function startTravelApp(options: {
  serverAddress?: string;
  services?: TravelServices;
  blobCacheDirectory?: string;
} = {}): Promise<TravelApp> {
  const serverAddress = options.serverAddress ?? process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const services = options.services ?? new FakeTravelServices();
  const flow = new TravelConversationFlow(services);
  const registry = new Registry([flow]);
  const directory = options.blobCacheDirectory ?? (await mkdtemp(join(tmpdir(), "travel-blob-")));
  const blobCache = openBlobCache({ directory, maxBytes: 256 << 20 });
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
  const controller = new TravelController(client, flow);
  return {
    controller,
    services,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
