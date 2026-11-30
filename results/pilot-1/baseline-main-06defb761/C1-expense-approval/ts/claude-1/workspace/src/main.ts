import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ExpenseClaimController } from "./controller.js";

/** Walks every user action against a running Dex Server (DEX_FLOW_SERVICE_ADDRESS, default 127.0.0.1:8801). */
async function waitForStage(controller: ExpenseClaimController, claimNumber: string, ...stages: string[]): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const current = (await controller.getClaimStatus(claimNumber))?.stage;
    if (current !== undefined && stages.includes(current)) {
      return;
    }
    await sleep(200);
  }
  throw new Error(`${claimNumber} did not reach ${stages.join("/")}`);
}

const directory = await mkdtemp(join(tmpdir(), "expense-claims-"));
const controller = await ExpenseClaimController.start({
  serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  blobCacheDirectory: directory,
});
try {
  const run = Date.now().toString(36);
  const small = { claimNumber: `S-${run}`, employee: "alice", manager: "bob", amountUsd: 120, description: "Taxi" };
  const large = { claimNumber: `L-${run}`, employee: "alice", manager: "bob", amountUsd: 900, description: "Conference" };

  console.log("submit small", await controller.submitClaim(small));
  await waitForStage(controller, small.claimNumber, "paid");
  console.log("small", await controller.getClaimStatus(small.claimNumber));

  console.log("submit large", await controller.submitClaim(large));
  console.log("duplicate number", await controller.submitClaim({ ...large, amountUsd: 1 }));
  console.log("pending", await controller.getClaimStatus(large.claimNumber));
  console.log("wrong manager", await controller.decideAsManager(large.claimNumber, "mallory", true));
  const [first, second] = await Promise.all([
    controller.decideAsManager(large.claimNumber, "bob", true, "ok"),
    controller.decideAsManager(large.claimNumber, "bob", false, "no"),
  ]);
  console.log("concurrent decisions", first, second);
  await waitForStage(controller, large.claimNumber, "paid", "rejected");
  console.log("large", await controller.getClaimStatus(large.claimNumber));
} finally {
  await controller.stop();
  await rm(directory, { recursive: true, force: true });
}
