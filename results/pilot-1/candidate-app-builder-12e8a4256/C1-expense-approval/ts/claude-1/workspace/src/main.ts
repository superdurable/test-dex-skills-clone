import { Client, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimController } from "./controller.js";
import { fixedPayrollService } from "./payroll.js";
import { createRegistry } from "./registry.js";

export async function startExpenseClaims(serverAddress: string, blobCacheDirectory: string) {
  const { registry, expenseClaimFlow } = createRegistry(fixedPayrollService);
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
  const controller = new ExpenseClaimController(client, expenseClaimFlow);
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { controller, stop };
}

// Run directly: node dist/main.js <serverAddress>
if (import.meta.url === `file://${process.argv[1]}`) {
  const address = process.argv[2] ?? "localhost:7233";
  const app = await startExpenseClaims(address, ".blob-cache");
  console.log("expense claim worker ready on", address);
  process.on("SIGINT", () => void app.stop().then(() => process.exit(0)));
}
