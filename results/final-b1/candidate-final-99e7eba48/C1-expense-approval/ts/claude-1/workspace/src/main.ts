import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimController } from "./expense-claim-controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { FixedPayrollService } from "./services.js";

export async function startExpenseClaims(serverAddress: string, blobCacheDirectory: string, financeDirectorId: string) {
  const flow = new ExpenseClaimFlow(new FixedPayrollService());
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
  const controller = new ExpenseClaimController(client, flow, { financeDirectorId });
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { controller, client, flow, stop };
}

// Demo: `npm start` against a running Dex Server.
if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startExpenseClaims(
    process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
    process.env.BLOB_CACHE_DIR ?? "./.blob-cache",
    process.env.FINANCE_DIRECTOR_ID ?? "finance-director",
  );
  const claim = { claimNumber: `DEMO-${process.pid}`, employee: "alice", manager: "bob", amountUsd: 900, description: "Conference travel" };
  console.log(await app.controller.submitClaim(claim));
  console.log(await app.controller.getClaimState(claim.claimNumber));
  console.log(await app.controller.decideClaim(claim.claimNumber, "MANAGER", "bob", true, "ok"));
  await app.stop();
}
