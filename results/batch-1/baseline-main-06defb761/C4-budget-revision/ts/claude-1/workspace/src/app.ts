import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { BudgetRevisionRoundFlow } from "./flow.js";
import { fakeApprovalService, fakeSpreadsheetService, type ApprovalService, type SpreadsheetService } from "./services.js";

export interface DexApplication {
  readonly flow: BudgetRevisionRoundFlow;
  readonly client: Client;
  stop(): Promise<void>;
}

export async function startDexApplication(options: {
  serverAddress: string;
  blobCacheDirectory: string;
  approvals?: ApprovalService;
  sheets?: SpreadsheetService;
}): Promise<DexApplication> {
  const flow = new BudgetRevisionRoundFlow(options.approvals ?? fakeApprovalService, options.sheets ?? fakeSpreadsheetService);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: options.blobCacheDirectory, maxBytes: 64 << 20 });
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
  return {
    flow,
    client,
    async stop() {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}
