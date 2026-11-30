import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startExpenseApplication } from "./app.js";
import { ExpenseClaimController } from "./controller.js";
import { FixedPayrollService } from "./payroll.js";

const FINANCE_DIRECTOR = "dana-finance-director";
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

const directory = await mkdtemp(join(tmpdir(), "expense-claims-"));
const app = await startExpenseApplication({
  serverAddress,
  blobCacheDirectory: directory,
  financeDirectorId: FINANCE_DIRECTOR,
  payroll: new FixedPayrollService(),
});
try {
  const controller = new ExpenseClaimController(app.client, app.flow);
  const run = Date.now().toString(36); // demo only: unique claim numbers per run
  const small = { claimNumber: `C-${run}-1`, employeeId: "erin", managerId: "mo", amountUsdCents: 120_00, description: "Taxi" };
  const large = { claimNumber: `C-${run}-2`, employeeId: "erin", managerId: "mo", amountUsdCents: 900_00, description: "Conference" };

  console.log("submit small", await controller.submitClaim(small));
  console.log("submit large", await controller.submitClaim(large));
  console.log("large state", await controller.getClaimState(large.claimNumber, "erin", FINANCE_DIRECTOR));

  const both = await Promise.all([
    controller.decideClaim(large.claimNumber, { role: "manager", actorId: "mo", approve: true, comment: "ok" }),
    controller.decideClaim(large.claimNumber, { role: "manager", actorId: "mo", approve: false, comment: "no" }),
  ]);
  console.log("concurrent decisions", both);

  for (const claim of [small, large]) {
    for (let i = 0; i < 20; i++) {
      const state = await controller.getClaimState(claim.claimNumber, "erin", FINANCE_DIRECTOR);
      if (state?.status === "paid") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    console.log(claim.claimNumber, await controller.getClaimState(claim.claimNumber, "erin", FINANCE_DIRECTOR));
  }
} finally {
  await app.stop();
  await rm(directory, { recursive: true, force: true });
}
