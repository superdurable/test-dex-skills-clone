import { BlobCache, Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { fakePayrollService, type PayrollService } from "./payroll.js";

export async function startExpenseClaimApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
  payroll?: PayrollService;
}) {
  const flow = new ExpenseClaimFlow(options.payroll ?? fakePayrollService);
  const registry = new Registry([flow]);
  const blobCache: BlobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 1 << 28 });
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
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { flow, client, stop };
}
