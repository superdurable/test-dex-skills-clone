import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExpenseClaimFlow } from "./flow.js";

export async function startDexApplication(opts: { serverAddress: string; payrollBaseUrl: string; managerDeadlineMs: number }) {
  const flow = new ExpenseClaimFlow({ payrollBaseUrl: opts.payrollBaseUrl, managerDeadlineMs: opts.managerDeadlineMs });
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), "expense-claims-cache-"));
  const blobCache = openBlobCache({ directory: dir, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress: opts.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (e) {
    await worker.close();
    blobCache.close();
    throw e;
  }
  const client = new Client(registry, blobCache, { serverAddress: opts.serverAddress });
  return {
    flow, client,
    async stop() { await worker.close(); await client.close(); blobCache.close(); },
  };
}
