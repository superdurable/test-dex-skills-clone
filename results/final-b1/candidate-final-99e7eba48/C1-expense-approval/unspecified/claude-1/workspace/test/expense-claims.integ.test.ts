import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { AttributeMatch, StepExecutionId, TimerId, stringCodec } from "@superdurable/dex";

import { startExpenseClaimApplication } from "../src/application.js";
import { claimStatus, MANAGER_DEADLINE_TIMER_ID } from "../src/expense-claim-flow.js";
import { flowIdForClaim } from "../src/controller.js";
import type { PayrollService, ReimbursementRequest } from "../src/payroll.js";

// Fake payroll: records every call, never deduplicates the calls, but pays once per reference.
const calls: ReimbursementRequest[] = [];
const paidReferences = new Set<string>();
let failAfterPayingFor: string | undefined;
let downFor: string | undefined;
const payroll: PayrollService = {
  async reimburse(request) {
    calls.push(request);
    if (downFor === request.employee) {
      throw new Error("payroll unavailable");
    }
    paidReferences.add(request.reference);
    if (failAfterPayingFor === request.employee) {
      failAfterPayingFor = undefined; // times out once, after the payment already happened
      throw new Error("payroll timed out after paying");
    }
    return { paymentNumber: `PAY-${request.reference}` };
  },
};

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
let directory: string;
let app: Awaited<ReturnType<typeof startExpenseClaimApplication>>;
const id = (prefix: string) => `${prefix}-${randomUUID()}`;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "expense-claims-test-"));
  app = await startExpenseClaimApplication({ serverAddress, blobCacheDirectory: directory, payroll });
});
after(async () => {
  await app.stop();
  await rm(directory, { recursive: true, force: true });
});

const waitForStatus = (claimNumber: string, status: string) =>
  app.client.waitForAttributeMatch(flowIdForClaim(claimNumber), claimStatus, AttributeMatch.equalTo(status), {
    requestTimeoutMs: 30_000,
  });
const waitClosed = async (claimNumber: string) => {
  const result = await app.client.waitForFlow(flowIdForClaim(claimNumber), 60_000);
  assert.equal(result.status, "completed");
  return result;
};
const claimOf = (claimNumber: string, amountCents: number, employee = "ann") => ({
  claimNumber, employee, manager: "bob", amountCents, description: "test",
});

test("claim of exactly 500 USD is approved automatically and paid once", async () => {
  const n = id("small");
  const { controller } = app;
  assert.equal((await controller.submitClaim(claimOf(n, 500_00))).outcome, "submitted");
  const result = await waitClosed(n);
  assert.equal(result.singleOutput(stringCodec), `PAY-expense-claim-${n}`);
  const state = await controller.getClaimState(n);
  assert.equal(state?.status, "PAID");
  assert.equal(state?.paymentNumber, `PAY-expense-claim-${n}`);
  assert.equal(state?.decision?.source, "automatic");
  assert.equal(calls.filter((c) => c.reference === `expense-claim-${n}`).length, 1);
});

test("duplicate claim number: same claim attaches, different claim conflicts", async () => {
  const n = id("dup");
  const { controller } = app;
  assert.equal((await controller.submitClaim(claimOf(n, 900_00))).outcome, "submitted");
  assert.equal((await controller.submitClaim(claimOf(n, 900_00))).outcome, "submitted");
  assert.equal((await controller.submitClaim(claimOf(n, 901_00))).outcome, "claim-number-conflict");
  assert.equal(await controller.getClaimState("missing-" + n), undefined);
});

test("two simultaneous decisions: exactly one counts and the other is told", async () => {
  const n = id("race");
  const { controller } = app;
  await controller.submitClaim(claimOf(n, 501_00));
  await waitForStatus(n, "PENDING_MANAGER");
  const pending = await controller.getClaimState(n);
  assert.equal(pending?.awaitingDecisionFrom, "manager");

  const wrong = await controller.decideAsManager(n, "mallory", "approve");
  assert.deepEqual(wrong, { outcome: "not-accepted", reason: "NOT_THE_CLAIMS_MANAGER" });
  const early = await controller.decideAsFinanceDirector(n, "dora", "approve");
  assert.deepEqual(early, { outcome: "not-accepted", reason: "NOT_YET_ESCALATED" });

  const results = await Promise.all([
    controller.decideAsManager(n, "bob", "approve", "fine"),
    controller.decideAsManager(n, "bob", "reject", "no"),
  ]);
  assert.equal(results.filter((r) => r.outcome === "accepted").length, 1);
  const loser = results.find((r) => r.outcome !== "accepted");
  assert.equal(loser?.outcome, "not-accepted");
  if (loser?.outcome === "not-accepted") {
    // Told "already decided", or "closed" when the approved claim was paid and the Flow closed first.
    assert.ok(loser.reason === "ALREADY_DECIDED" || loser.reason === "CLAIM_CLOSED");
  }

  const state = await controller.getClaimState(n);
  const winnerApproved = results[0]!.outcome === "accepted";
  assert.equal(state?.decision?.outcome, winnerApproved ? "approve" : "reject");
  assert.equal(state?.decision?.source, "manager");
  const result = await waitClosed(n);
  if (winnerApproved) {
    assert.equal(result.singleOutput(stringCodec), `PAY-expense-claim-${n}`);
    assert.equal((await controller.getClaimState(n))?.status, "PAID");
  } else {
    assert.equal(result.singleOutput(stringCodec), "REJECTED");
    assert.equal((await controller.getClaimState(n))?.status, "REJECTED");
    assert.equal(calls.filter((c) => c.reference === `expense-claim-${n}`).length, 0);
  }
});

test("manager silent for 3 days: finance director decides and the manager no longer counts", async () => {
  const n = id("escalate");
  const { controller, client } = app;
  await controller.submitClaim(claimOf(n, 2000_00));
  await waitForStatus(n, "PENDING_MANAGER");
  // Keep the real 3-day deadline and skip its Timer.
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      await client.skipTimer(flowIdForClaim(n), StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId(MANAGER_DEADLINE_TIMER_ID));
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  await waitForStatus(n, "PENDING_FINANCE_DIRECTOR");
  assert.equal((await controller.getClaimState(n))?.awaitingDecisionFrom, "finance_director");
  assert.deepEqual(await controller.decideAsManager(n, "bob", "approve"), {
    outcome: "not-accepted",
    reason: "ESCALATED_TO_FINANCE_DIRECTOR",
  });
  assert.deepEqual(await controller.decideAsFinanceDirector(n, "dora", "reject", "too high"), { outcome: "accepted" });
  const result = await waitClosed(n);
  assert.equal(result.singleOutput(stringCodec), "REJECTED");
  const state = await controller.getClaimState(n);
  assert.equal(state?.status, "REJECTED");
  assert.equal(state?.decision?.source, "finance_director");
  assert.equal(state?.decision?.comment, "too high");
  assert.deepEqual(await controller.decideAsFinanceDirector(n, "dora", "approve"), {
    outcome: "not-accepted",
    reason: "CLAIM_CLOSED",
  });
});

test("payroll times out after paying: the retry uses the same reference, so one payment", async () => {
  const n = id("timeout");
  const employee = `emp-${n}`;
  failAfterPayingFor = employee;
  await app.controller.submitClaim(claimOf(n, 100_00, employee));
  await waitClosed(n);
  const mine = calls.filter((c) => c.reference === `expense-claim-${n}`);
  assert.equal(mine.length, 2);
  assert.equal(new Set(mine.map((c) => c.reference)).size, 1);
  assert.equal((await app.controller.getClaimState(n))?.status, "PAID");
});
