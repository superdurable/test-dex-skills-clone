import { Client, Registry, Worker, openBlobCache, type BlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GradingFlow } from "./grading.js";
import { MarkingSessionFlow } from "./session.js";

export interface App {
  readonly client: Client;
  readonly sessionFlow: MarkingSessionFlow;
  close(): Promise<void>;
}

/** Wires one Registry, BlobCache, Worker and Client for the process. */
export async function startApp(): Promise<App> {
  const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
  const scoringUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!scoringUrl) {
    throw new Error("DEX_TEST_SERVICES_URL is not set");
  }
  let client: Client | undefined;
  const getClient = (): Client => {
    if (!client) throw new Error("client not ready");
    return client;
  };
  const gradingFlow = new GradingFlow(() => scoringUrl);
  const sessionFlow = new MarkingSessionFlow(getClient, gradingFlow);
  const registry = new Registry([sessionFlow, gradingFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "marking-cache-"));
  const blobCache: BlobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  client = new Client(registry, blobCache, { serverAddress });
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 30_000 });
  return {
    client,
    sessionFlow,
    close: async () => {
      await worker.close();
      await client!.close();
      blobCache.close();
    },
  };
}
