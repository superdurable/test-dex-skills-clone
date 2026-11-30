import { Client, Worker, openBlobCache } from "@superdurable/dex";

import { ExpenseClaimController } from "./controller.js";
import { fixedPayrollService, type PayrollService } from "./payroll.js";
import { createExpenseClaimRegistry } from "./registry.js";

/** Wires one Registry, BlobCache, Worker, and Client, and returns the controller. */
export async function startExpenseClaimApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
  payroll?: PayrollService;
}) {
  const { registry, expenseClaimFlow } = createExpenseClaimRegistry(options.payroll ?? fixedPayrollService);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 256 << 20 });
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
  const controller = new ExpenseClaimController(client, expenseClaimFlow);

  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { controller, client, expenseClaimFlow, stop };
}
