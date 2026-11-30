import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Registry, Worker, openBlobCache, IdReusePolicy } from "@superdurable/dex";
import { FieldworkFlow } from "./fieldwork-flow.js";
import { StudyFlow } from "./study-flow.js";

/** Wires one Registry, BlobCache, Worker and Client (Flows get the Client lazily). */
export async function startDexApplication(serverAddress: string) {
  let client: Client | undefined;
  const clientProvider = () => {
    if (!client) throw new Error("client not ready");
    return client;
  };
  const fieldworkFlow = new FieldworkFlow();
  const studyFlow = new StudyFlow(clientProvider, () => fieldworkFlow);
  const registry = new Registry([fieldworkFlow, studyFlow]);
  const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "survey-blob-")), maxBytes: 256 << 20 });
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
  const stop = async () => {
    await worker.close();
    await client!.close();
    blobCache.close();
  };
  return { client, fieldworkFlow, studyFlow, stop };
}
export { IdReusePolicy };
