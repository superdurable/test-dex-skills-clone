// Run against a local Dex Server: `dexcli dev`, then `node dist/smoke.js [serverAddress]`.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExpenseClaimController } from "./controller.js";
import { startExpenseClaimApplication } from "./registry.js";

const app = await startExpenseClaimApplication({
  serverAddress: process.argv[2] ?? "localhost:7233",
  blobCacheDirectory: mkdtempSync(join(tmpdir(), "claims-")),
});
const controller = new ExpenseClaimController(app.client, app.flow);
const wait = async (n: string, s: string) => { for (let i = 0; i < 100; i++) { const st = await controller.getClaimState(n); if (st?.status === s) return st; await new Promise(r => setTimeout(r, 100)); } throw new Error(`${n} never ${s}`); };
try {
  const base = { employee: "emma", manager: "max", description: "taxi" };
  await controller.submitClaim({ ...base, claimNumber: "C-small", amountUsd: 120 });
  console.log("small", await wait("C-small", "paid"));
  await controller.submitClaim({ ...base, claimNumber: "C-big", amountUsd: 900 });
  console.log("big pending", (await wait("C-big", "pending-manager")).awaitingDecisionFrom);
  const results = await Promise.all([
    controller.decideClaim("C-big", { source: "manager", actorId: "max", outcome: "approve" }),
    controller.decideClaim("C-big", { source: "manager", actorId: "max", outcome: "reject" }),
  ]);
  console.log("concurrent", results);
  const winner = results.findIndex(r => r.accepted);
  console.log("big", await wait("C-big", winner === 0 ? "paid" : "rejected"));
} finally { await app.stop(); }
