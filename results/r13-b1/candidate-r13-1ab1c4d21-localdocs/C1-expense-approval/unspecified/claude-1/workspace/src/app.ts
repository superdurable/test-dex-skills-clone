import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { PayrollClient } from "./payroll.js";

export async function startDexApplication(serverAddress: string, payrollUrl: string, blobCacheDirectory: string) {
  const flow = new ExpenseClaimFlow(new PayrollClient(payrollUrl));
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 256 << 20 });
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
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { flow, client, worker, stop };
}
