// Run with a local server: `dexcli dev` in another terminal, then `npm run demo`.
import { ExpenseClaimController } from "./controller.js";
import type { Claim } from "./expense-claim-flow.js";

const run = Date.now().toString(36);
const claim = (suffix: string, amountCents: number): Claim => ({
  claimNumber: `${run}-${suffix}`, employee: "erin", manager: "max", amountCents, description: `demo ${suffix}`,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(claimNumber: string, controller: ExpenseClaimController, predicate: (s: string) => boolean) {
  for (let i = 0; i < 100; i++) {
    const state = await controller.getClaimState(claimNumber);
    if (state && predicate(state.status)) return state;
    await sleep(200);
  }
  throw new Error(`timeout waiting on ${claimNumber}`);
}

const controller = await ExpenseClaimController.start({ managerDeadlineMs: 4_000 });
try {
  // 1. Small claim: automatic approval and payment.
  const small = claim("small", 12_000);
  await controller.submitClaim(small);
  console.log("small ->", await until(small.claimNumber, controller, (s) => s === "PAID"));

  // 2. Large claim approved by the manager; a second concurrent/late decision is not accepted.
  const big = claim("big", 90_000);
  await controller.submitClaim(big);
  console.log("big submitted ->", (await until(big.claimNumber, controller, () => true)).awaitingDecisionFrom);
  console.log("wrong manager ->", await controller.decideAsManager(big.claimNumber, "someone-else", true));
  const [a, b] = await Promise.all([
    controller.decideAsManager(big.claimNumber, "max", true, "ok"),
    controller.decideAsManager(big.claimNumber, "max", false, "no"),
  ]);
  console.log("race ->", a, b);
  console.log("big ->", await until(big.claimNumber, controller, (s) => s === "PAID" || s === "REJECTED"));

  // 3. Manager silent for the deadline: finance director decides, manager is no longer counted.
  const slow = claim("slow", 70_000);
  await controller.submitClaim(slow);
  await until(slow.claimNumber, controller, (s) => s === "AWAITING_FINANCE_DIRECTOR");
  console.log("late manager ->", await controller.decideAsManager(slow.claimNumber, "max", true));
  console.log("director ->", await controller.decideAsFinanceDirector(slow.claimNumber, "finance-director", false, "over budget"));
  console.log("slow ->", await until(slow.claimNumber, controller, (s) => s === "REJECTED"));
  console.log("duplicate number ->", await controller.submitClaim({ ...slow, amountCents: 1 }));
} finally {
  await controller.stop();
}
