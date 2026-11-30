import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Worker, openBlobCache } from "@superdurable/dex";
import { Controller } from "./controller.js";
import { buildFlows } from "./registry.js";

export interface AppConfig {
  readonly serverAddress: string;
  readonly vendorBaseUrl: string;
  readonly pollSeconds: number;
  readonly refusedRetrySeconds: number;
}

export function configFromEnv(): AppConfig {
  const vendorBaseUrl = process.env.DEX_TEST_SERVICES_URL;
  if (!vendorBaseUrl) throw new Error("DEX_TEST_SERVICES_URL is not set");
  return {
    serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
    vendorBaseUrl,
    pollSeconds: Number(process.env.POLL_SECONDS ?? 10),
    refusedRetrySeconds: Number(process.env.REFUSED_RETRY_SECONDS ?? 30),
  };
}

/** Starts the Worker and Client and returns the controller. */
export async function startApplication(config: AppConfig) {
  let client!: Client;
  const flows = buildFlows(
    {
      vendorBaseUrl: config.vendorBaseUrl,
      pollMs: Math.max(1, config.pollSeconds) * 1000,
      refusedRetryMs: Math.max(1, config.refusedRetrySeconds) * 1000,
    },
    () => client,
  );
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "translation-blobs-")), maxBytes: 256 << 20 });
  // Every slot of every account can hold a Step execution; leave room for RPCs.
  const worker = new Worker(flows.registry, blobCache, {
    serverAddress: config.serverAddress,
    pull: { maxConcurrentTasks: 256 },
  });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (error) {
    await worker.close();
    blobCache.close();
    throw error;
  }
  client = new Client(flows.registry, blobCache, { serverAddress: config.serverAddress });
  const controller = new Controller(client, flows);
  return {
    controller,
    stop: async () => {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
