import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExpenseClaimController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { fixedPayrollService, type PayrollService } from "./services.js";

export const FINANCE_DIRECTOR_ID = process.env.FINANCE_DIRECTOR_ID ?? "finance-director";

export async function startExpenseClaims(serverAddress: string, payroll: PayrollService = fixedPayrollService) {
  const flow = new ExpenseClaimFlow(FINANCE_DIRECTOR_ID, payroll);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "expense-claims-")), maxBytes: 256 << 20 });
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
  return {
    controller: new ExpenseClaimController(client, flow),
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}

// `npm start` runs the Worker against a local Dex Server (dexcli dev).
if (import.meta.url === `file://${process.argv[1]}`) {
  const app = await startExpenseClaims(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
  process.on("SIGINT", () => void app.stop().then(() => process.exit(0)));
}
