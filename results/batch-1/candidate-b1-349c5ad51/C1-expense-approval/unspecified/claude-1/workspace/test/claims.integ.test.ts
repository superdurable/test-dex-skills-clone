import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, after, before } from "node:test";
import { startExpenseClaims, FINANCE_DIRECTOR_ID } from "../src/main.js";
import type { PayrollRequest, PayrollService } from "../src/services.js";
import type { ExpenseClaimController } from "../src/controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

// Fake payroll: dedupes by reference like the real one; can time out after paying or be down.
const payments = new Map<string, string>();
const calls: string[] = [];
let timeoutAfterPayingOnce = new Set<string>();
let down = false;
const payroll: PayrollService = {
  async reimburse(request: PayrollRequest) {
    calls.push(request.reference);
    if (down) throw new Error("payroll unavailable");
    if (!payments.has(request.reference)) payments.set(request.reference, `PAY-${payments.size + 1}`);
    if (timeoutAfterPayingOnce.delete(request.reference)) throw new Error("timeout after payment");
    return { paymentNumber: payments.get(request.reference)! };
  },
};

let app: Awaited<ReturnType<typeof startExpenseClaims>>;
let c: ExpenseClaimController;
before(async () => {
  app = await startExpenseClaims(serverAddress, payroll);
  c = app.controller;
});
after(async () => app.stop());

const newClaim = (amountUsd: number) => ({
  claimNumber: `CLM-${randomUUID()}`, employeeId: "emp", managerId: "mgr", amountUsd, description: "test",
});

async function until<T>(read: () => Promise<T | undefined>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const v = await read();
    if (v !== undefined && ok(v)) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("timed out waiting for state");
}
const waitStatus = (n: string, s: string) => until(() => c.getClaim(n), (v) => v.status === s);

test("claims up to 500 USD are approved automatically and paid once", async () => {
  const claim = newClaim(500);
  await c.submitClaim(claim);
  await c.submitClaim(claim); // duplicate submission is harmless
  const v = await waitStatus(claim.claimNumber, "PAID");
  assert.equal(v.decision?.role, "AUTO");
  assert.match(v.paymentNumber ?? "", /^PAY-/);
  assert.equal(calls.filter((r) => r === `expense-claim-${claim.claimNumber}`).length, 1);
});

test("larger claim waits for the manager; manager approval is paid; late decisions are refused", async () => {
  const claim = newClaim(500.01);
  await c.submitClaim(claim);
  const v = await waitStatus(claim.claimNumber, "AWAITING_MANAGER");
  assert.equal(v.pendingApproverId, "mgr");
  assert.equal((await c.decideAsManager(claim.claimNumber, { approverId: "someone", decision: "APPROVE" })).reason, "WRONG_APPROVER");
  assert.equal((await c.decideAsFinanceDirector(claim.claimNumber, { approverId: FINANCE_DIRECTOR_ID, decision: "APPROVE" })).reason, "NOT_YOUR_TURN");
  assert.equal((await c.decideAsManager(claim.claimNumber, { approverId: "mgr", decision: "APPROVE", comment: "ok" })).accepted, true);
  const paid = await waitStatus(claim.claimNumber, "PAID");
  assert.equal(paid.decision?.role, "MANAGER");
  assert.equal(paid.decision?.comment, "ok");
  const late = await c.decideAsManager(claim.claimNumber, { approverId: "mgr", decision: "REJECT" });
  assert.equal(late.accepted, false);
});

test("simultaneous decisions: exactly one is accepted", async () => {
  const claim = newClaim(900);
  await c.submitClaim(claim);
  await waitStatus(claim.claimNumber, "AWAITING_MANAGER");
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      c.decideAsManager(claim.claimNumber, { approverId: "mgr", decision: i % 2 ? "APPROVE" : "REJECT" })),
  );
  assert.equal(results.filter((r) => r.accepted).length, 1);
  for (const r of results.filter((x) => !x.accepted)) assert.ok(r.reason === "ALREADY_DECIDED" || r.reason === "BUSY" || r.reason === "CLAIM_CLOSED");
  const v = await until(() => c.getClaim(claim.claimNumber), (x) => x.status === "PAID" || x.status === "REJECTED");
  assert.equal(v.status === "PAID", v.decision?.decision === "APPROVE");
});

test("after 3 days the finance director decides and the manager no longer counts", async () => {
  const claim = newClaim(1200);
  await c.submitClaim(claim);
  await waitStatus(claim.claimNumber, "AWAITING_MANAGER");
  await c.skipManagerDeadline(claim.claimNumber);
  const v = await waitStatus(claim.claimNumber, "AWAITING_FINANCE_DIRECTOR");
  assert.equal(v.pendingApproverId, FINANCE_DIRECTOR_ID);
  assert.equal((await c.decideAsManager(claim.claimNumber, { approverId: "mgr", decision: "APPROVE" })).accepted, false);
  assert.equal((await c.decideAsFinanceDirector(claim.claimNumber, { approverId: FINANCE_DIRECTOR_ID, decision: "REJECT", comment: "no" })).accepted, true);
  const done = await waitStatus(claim.claimNumber, "REJECTED");
  assert.equal(done.decision?.role, "FINANCE_DIRECTOR");
});

test("payroll timing out after paying is retried with the same reference and pays once", async () => {
  const claim = newClaim(100);
  timeoutAfterPayingOnce.add(`expense-claim-${claim.claimNumber}`);
  await c.submitClaim(claim);
  const v = await waitStatus(claim.claimNumber, "PAID");
  assert.equal(payments.size > 0, true);
  assert.equal(v.paymentNumber, payments.get(`expense-claim-${claim.claimNumber}`));
  assert.ok(calls.filter((r) => r === `expense-claim-${claim.claimNumber}`).length >= 2);
});
