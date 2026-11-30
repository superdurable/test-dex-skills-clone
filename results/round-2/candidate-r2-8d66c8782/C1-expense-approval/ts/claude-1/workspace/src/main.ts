import { Client, Registry, Worker, openBlobCache } from "@superdurable/dex";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExpenseClaimController } from "./controller.js";
import { ExpenseClaimFlow } from "./expense-claim-flow.js";
import { fixedPayrollService } from "./payroll.js";

const FINANCE_DIRECTOR_ID = "finance-director";

export async function startApplication(serverAddress: string) {
  const flow = new ExpenseClaimFlow(fixedPayrollService, FINANCE_DIRECTOR_ID);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: await mkdtemp(join(tmpdir(), "expense-claims-")), maxBytes: 64 << 20 });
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
    client,
    controller: new ExpenseClaimController(client, flow),
    async stop(): Promise<void> {
      await worker.close();
      await client.close();
      blobCache.close();
    },
  };
}

// Demo: node dist/main.js <dex server address printed by `dexcli dev`>
const isMain = process.argv[1]?.endsWith("main.js");
if (isMain) {
  const app = await startApplication(process.argv[2] ?? process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
  try {
    const c = app.controller;
    const id = `C-${process.pid}`;
    const claim = { claimNumber: id, employee: "alice", manager: "bob", amountUsd: 900, description: "Conference" };
    console.log(await c.submitClaim(claim));
    await new Promise((r) => setTimeout(r, 500));
    console.log(await c.getClaimState(id));
    console.log("finance too early:", await c.financeDirectorDecide(id, FINANCE_DIRECTOR_ID, "approved"));
    const [a, b] = await Promise.all([
      c.managerDecide(id, "bob", "approved", "ok"),
      c.managerDecide(id, "bob", "rejected"),
    ]);
    console.log("concurrent:", a, b);
    await new Promise((r) => setTimeout(r, 1500));
    console.log(await c.getClaimState(id));
  } finally {
    await app.stop();
  }
}
