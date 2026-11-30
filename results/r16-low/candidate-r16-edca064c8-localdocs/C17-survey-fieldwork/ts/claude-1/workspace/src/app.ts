import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FieldworkFlow } from "./fieldwork-flow.js";
import { StudyFlow } from "./study-flow.js";

export async function startDexApplication(serverAddress: string) {
  let client: Client | undefined;
  const fieldworkFlow = new FieldworkFlow();
  const studyFlow = new StudyFlow(
    () => client!,
    () => fieldworkFlow,
  );
  const registry = new Registry([fieldworkFlow, studyFlow]);
  const cacheDirectory = await mkdtemp(join(tmpdir(), "panel-studies-"));
  const blobCache = openBlobCache({ directory: cacheDirectory, maxBytes: 1 << 30 });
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
  const c = client;
  async function stop(): Promise<void> {
    await worker.close();
    await c.close();
    blobCache.close();
    await rm(cacheDirectory, { recursive: true, force: true });
  }
  return { client: c, fieldworkFlow, studyFlow, stop };
}
