import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimFlow } from "./claim-flow.js";
import { ExpenseClaimController } from "./controller.js";
import { FixedPayrollService } from "./services.js";
import type { PayrollService } from "./services.js";

export async function startApplication(serverAddress: string, blobCacheDirectory: string, payroll: PayrollService = new FixedPayrollService()) {
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 1 << 28 });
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
  const controller = new ExpenseClaimController(client, flow);
  return {
    controller,
    client,
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
