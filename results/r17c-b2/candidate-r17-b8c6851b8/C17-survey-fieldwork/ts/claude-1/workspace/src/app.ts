import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FieldworkFlow } from "./fieldwork.js";
import { StudyFlow } from "./study.js";

export async function startDexApplication(serverAddress: string) {
  const fieldworkFlow = new FieldworkFlow();
  let clientRef: Client | undefined;
  const studyFlow = new StudyFlow(() => {
    if (!clientRef) throw new Error("client not ready");
    return { client: clientRef, fieldwork: fieldworkFlow };
  });
  const registry = new Registry([fieldworkFlow, studyFlow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "study-blob-")), maxBytes: 256 << 20 });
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
  clientRef = client;
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { client, fieldworkFlow, studyFlow, stop };
}
