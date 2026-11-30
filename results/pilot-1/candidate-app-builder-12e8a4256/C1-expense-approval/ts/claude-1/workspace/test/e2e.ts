// Run against a real Dex Server: node dist/test/e2e.js <serverAddress>
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimController } from "../src/controller.js";
import type { ClaimStatus } from "../src/claim.js";
import type { PayrollService } from "../src/payroll.js";
import { createRegistry } from "../src/registry.js";

const address = process.argv[2] ?? "localhost:8801";
const run = String(process.pid);

// Payroll: down for the first two calls, then times out AFTER paying once, then answers.
const payments = new Map<string, string>();
let calls = 0;
const payroll: PayrollService = {
  async reimburse(request) {
    calls++;
    if (calls <= 2) throw new Error("payroll down");
    const number = payments.get(request.reference) ?? `PAY-${payments.size + 1}`;
    payments.set(request.reference, number);
    if (calls === 3) throw new Error("timeout after paying");
    return { paymentNumber: number };
  },
};

const { registry, expenseClaimFlow } = createRegistry(payroll, 3_000);
const blobCache = openBlobCache({ directory: mkdtempSync(join(tmpdir(), "claims-")), maxBytes: 64 << 20 });
const worker = new Worker(registry, blobCache, { serverAddress: address });
await worker.start();
await worker.waitPullRegistered({ timeoutMs: 30_000 });
const client = new Client(registry, blobCache, { serverAddress: address });
const controller = new ExpenseClaimController(client, expenseClaimFlow);

async function until(claimNumber: string, status: ClaimStatus, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const view = await controller.getClaimState(claimNumber);
    if (view?.status === status) return view;
    if (Date.now() > end) throw new Error(`${claimNumber} stuck at ${view?.status}, wanted ${status}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const claim = (n: string, amountUsd: number) => ({ claimNumber: `${n}-${run}`, employee: "erin", manager: "mia", amountUsd, description: "test" });

try {
  // 1. small claim: automatic approval, paid despite payroll outage and a timeout after paying
  const small = claim("small", 500);
  assert.deepEqual(await controller.submitClaim(small), { accepted: true });
  const paid = await until(small.claimNumber, "paid");
  assert.equal(paid.decision?.decidedByRole, "automatic");
  assert.equal(paid.payrollPaymentNumber, "PAY-1");
  assert.equal(payments.size, 1, "exactly one payment");

  // 2. manager approves a larger claim; a second concurrent decision is not accepted
  const big = claim("big", 500.01);
  await controller.submitClaim(big);
  assert.equal((await until(big.claimNumber, "awaiting-manager")).awaitingDecisionFrom, "manager");
  assert.equal((await controller.decideAsManager(big.claimNumber, "someone-else", "approved")).accepted, false);
  const racers = await Promise.all([
    controller.decideAsManager(big.claimNumber, "mia", "approved", "ok"),
    controller.decideAsManager(big.claimNumber, "mia", "rejected", "no"),
    controller.decideAsFinanceDirector(big.claimNumber, "dana", "rejected"),
  ]);
  assert.equal(racers.filter((r) => r.accepted).length, 1, JSON.stringify(racers));
  const decided = await controller.getClaimState(big.claimNumber);
  assert.ok(decided?.decision && ["approved", "rejected"].includes(decided.decision.outcome));
  console.log("race result", JSON.stringify(racers));

  // 3. manager silent -> finance director; manager's late decision is refused
  const late = claim("late", 9000);
  await controller.submitClaim(late);
  const esc = await until(late.claimNumber, "awaiting-finance-director");
  assert.equal(esc.awaitingDecisionFrom, "finance-director");
  assert.equal((await controller.decideAsManager(late.claimNumber, "mia", "approved")).accepted, false);
  assert.deepEqual(await controller.decideAsFinanceDirector(late.claimNumber, "dana", "rejected", "too much"), { accepted: true });
  const rej = await until(late.claimNumber, "rejected");
  assert.equal(rej.decision?.decidedByRole, "finance-director");
  assert.equal((await controller.decideAsFinanceDirector(late.claimNumber, "dana", "approved")).accepted, false);

  // 4. unknown claim
  assert.equal(await controller.getClaimState("nope-" + run), undefined);
  console.log("e2e ok");
} finally {
  await worker.close();
  await client.close();
  blobCache.close();
}
