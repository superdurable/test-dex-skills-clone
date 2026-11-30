import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { AdoptionApplicationFlow } from "./adoption-application-flow.js";
import { DexRuntime } from "./dex-runtime.js";
import { HomeVisitFlow } from "./home-visit-flow.js";
import { VisitService, fixedVisitService } from "./services.js";
import { AdoptionController } from "./controller.js";

export interface AdoptionApplication {
  readonly controller: AdoptionController;
  readonly client: Client;
  stop(): Promise<void>;
}

/** Wires Registry, Worker and Client once per process, and returns the controller. */
export async function startAdoptionApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
  visitService?: VisitService;
}): Promise<AdoptionApplication> {
  const runtime = new DexRuntime();
  const visitService = options.visitService ?? fixedVisitService;
  const applicationFlow = new AdoptionApplicationFlow(runtime);
  const homeVisitFlow = new HomeVisitFlow(visitService, runtime);
  const registry = new Registry([applicationFlow, homeVisitFlow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 * 1024 * 1024 });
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
  runtime.set(client, applicationFlow, homeVisitFlow);
  const controller = new AdoptionController(client, applicationFlow, homeVisitFlow);

  return {
    controller,
    client,
    stop: async () => {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
