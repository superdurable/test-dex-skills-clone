import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { FieldworkFlow } from "./fieldwork-flow.js";
import { fixedPanelService, type PanelService } from "./services.js";
import { StudyFlow } from "./study-flow.js";
import type { Wiring } from "./wiring.js";

export interface AppOptions {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly panelService?: PanelService;
}

export async function startSurveyApplication(options: AppOptions) {
  const wiring: Wiring = {};
  const fieldworkFlow = new FieldworkFlow(options.panelService ?? fixedPanelService, wiring);
  const studyFlow = new StudyFlow(wiring, fieldworkFlow);
  wiring.studyFlow = studyFlow;
  const registry = new Registry([fieldworkFlow, studyFlow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 1 << 30 });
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
  wiring.client = client;

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { fieldworkFlow, studyFlow, client, stop };
}
