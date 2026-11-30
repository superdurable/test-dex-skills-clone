import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { AdoptionFlow } from "./adoption.js";
import { Controller } from "./controller.js";
import { HomeVisitFlow } from "./visit.js";
import { VisitService } from "./visit-service.js";

export async function startApplication(serverAddress: string, visitService = VisitService.fromEnvironment()) {
  let client: Client | undefined;
  let adoption: AdoptionFlow | undefined;
  const visitFlow = new HomeVisitFlow({
    service: visitService,
    client: () => client!,
    adoption: () => adoption!,
  });
  adoption = new AdoptionFlow({ client: () => client!, visitFlow });

  const registry = new Registry([adoption, visitFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "shelter-blobs-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  client = new Client(registry, blobCache, { serverAddress });
  const controller = new Controller(client, adoption, visitFlow);

  async function stop(): Promise<void> {
    await worker.close();
    await client!.close();
    blobCache.close();
    rmSync(cacheDirectory, { recursive: true, force: true });
  }
  return { controller, stop };
}
