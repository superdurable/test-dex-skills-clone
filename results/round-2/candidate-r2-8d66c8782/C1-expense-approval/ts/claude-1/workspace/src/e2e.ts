// Run against `dexcli dev`: node dist/e2e.js <server address>
import assert from "node:assert/strict";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { startApplication } from "./main.js";

const app = await startApplication(process.argv[2] ?? "127.0.0.1:8801");
const c = app.controller;
const run = `${process.pid}`;
const claim = (n: string, amountUsd: number) => ({ claimNumber: `${n}-${run}`, employee: "alice", manager: "bob", amountUsd, description: "x" });
const until = async (id: string, status: string) => {
  for (let i = 0; i < 60; i++) {
    const s = await c.getClaimState(id);
    if (s?.status === status) return s;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${id} never reached ${status}: ${JSON.stringify(await c.getClaimState(id))}`);
};
try {
  // 500 is auto-approved and paid.
  const a = claim("auto", 500);
  await c.submitClaim(a);
  const paid = await until(a.claimNumber, "paid");
  assert.equal(paid.payrollPaymentNumber, "PAY-0001");
  assert.equal(paid.decision?.decidedBy, "automatic");

  // Manager approval of a larger claim; resubmission is idempotent.
  const m = claim("mgr", 500.01);
  await c.submitClaim(m);
  assert.deepEqual(await c.submitClaim(m), { submitted: true });
  await until(m.claimNumber, "awaiting-decision");
  assert.deepEqual(await c.managerDecide(m.claimNumber, "mallory", "approved"), { accepted: false, reason: "not-authorized" });
  assert.deepEqual(await c.managerDecide(m.claimNumber, "bob", "approved", "ok"), { accepted: true });
  assert.equal((await until(m.claimNumber, "paid")).decision?.decidedBy, "manager");
  assert.deepEqual((await c.managerDecide(m.claimNumber, "bob", "rejected")).accepted, false);

  // Escalation: after the deadline only the finance director counts.
  const f = claim("fin", 900);
  await c.submitClaim(f);
  await until(f.claimNumber, "awaiting-decision");
  await app.client.skipTimer(`expense-claim-${f.claimNumber}`, StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
  for (let i = 0; i < 40 && (await c.getClaimState(f.claimNumber))?.awaitingDecisionFrom !== "finance-director"; i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal((await c.getClaimState(f.claimNumber))?.awaitingDecisionFrom, "finance-director");
  assert.deepEqual(await c.managerDecide(f.claimNumber, "bob", "approved"), { accepted: false, reason: "not-your-turn" });
  assert.deepEqual(await c.financeDirectorDecide(f.claimNumber, "finance-director", "rejected", "no"), { accepted: true });
  const rejected = await until(f.claimNumber, "rejected");
  assert.equal(rejected.decision?.decidedBy, "finance-director");
  console.log("e2e ok");
} finally {
  await app.stop();
}
