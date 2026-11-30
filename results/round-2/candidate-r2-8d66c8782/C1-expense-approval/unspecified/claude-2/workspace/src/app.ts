import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import type { PayrollService } from "./services.js";

export interface AppConfig {
  readonly serverAddress: string;
  readonly blobCacheDirectory: string;
  readonly financeDirector: string;
  readonly payroll: PayrollService;
}

export async function startExpenseClaimApp(config: AppConfig) {
  const flow = new ExpenseClaimFlow(config.payroll, config.financeDirector);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: config.blobCacheDirectory, maxBytes: 64 << 20 });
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
  return {
    controller: new ExpenseClaimController(client, flow),
    client,
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
