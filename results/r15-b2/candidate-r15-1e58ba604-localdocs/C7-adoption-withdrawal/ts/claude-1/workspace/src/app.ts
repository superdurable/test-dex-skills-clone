import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ApplicationFlow } from "./application-flow.js";
import type { AppConfig } from "./config.js";
import { HomeVisitFlow } from "./home-visit-flow.js";
import { VisitService } from "./visit-service.js";

/** Wires the Registry, Worker and Client of the application. */
export async function startDexApplication(config: AppConfig) {
  const visitService = new VisitService(config.visitServiceUrl);
  let client: Client | undefined;
  const clientProvider = (): Client => {
    if (!client) throw new Error("Dex client is not ready");
    return client;
  };
  const homeVisitFlow = new HomeVisitFlow(visitService, config);
  const applicationFlow = new ApplicationFlow(homeVisitFlow, clientProvider, config);
  const registry = new Registry([applicationFlow, homeVisitFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "adoption-blobs-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 256 << 20 });
  const serverAddress = config.dexServerAddress;
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
    throw failure;
  }
  client = new Client(registry, blobCache, { serverAddress });
  const readyClient = client;

  async function stop(): Promise<void> {
    await worker.close();
    await readyClient.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
  return { client: readyClient, applicationFlow, homeVisitFlow, stop };
}
