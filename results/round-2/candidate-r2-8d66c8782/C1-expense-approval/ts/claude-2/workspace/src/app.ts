import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import type { PayrollService } from "./payroll.js";

export interface AppConfig {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly financeDirectorId: string;
  readonly payroll: PayrollService;
}

/** Wires one Registry, Worker, and Client. Call stop() after no more requests are admitted. */
export async function startExpenseApplication(config: AppConfig) {
  const flow = new ExpenseClaimFlow(config.payroll, config.financeDirectorId);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: config.blobCacheDirectory, maxBytes: 256 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress: config.serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress: config.serverAddress });
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { flow, client, stop };
}
