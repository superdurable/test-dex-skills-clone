import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Services } from "./services.js";
import { VisaApplicationFlow } from "./visa-flow.js";

export async function startDexApplication(serverAddress: string, services = new Services()) {
  const visaFlow = new VisaApplicationFlow(services);
  const registry = new Registry([visaFlow]);
  const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "visa-blob-")), maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) {
    await worker.close();
    blobCache.close();
    throw e;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  return {
    visaFlow, client,
    stop: async () => { await worker.close(); await client.close(); blobCache.close(); },
  };
}
