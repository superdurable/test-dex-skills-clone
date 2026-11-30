import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client, Registry, StepExecutionId, TimerId, Worker, openBlobCache } from "@superdurable/dex";
import { ExpenseClaimController } from "../../src/expense-claim-controller.js";
import { ExpenseClaimFlow, claimFlowId } from "../../src/expense-claim-flow.js";
import type { PayrollPaymentRequest, PayrollPaymentResult, PayrollService } from "../../src/services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

/** Idempotent by reference. Optionally fails after paying (timeout) or before paying (outage). */
class FakePayroll implements PayrollService {
  public readonly calls: string[] = [];
  public readonly payments = new Map<string, string>();
  public failAfterPayingTimes = 0;
  public down = false;

  public async pay(request: PayrollPaymentRequest): Promise<PayrollPaymentResult> {
    this.calls.push(request.reference);
    if (this.down) throw new Error("payroll down");
    if (!this.payments.has(request.reference)) this.payments.set(request.reference, `PAY-${this.payments.size + 1}`);
    if (this.failAfterPayingTimes > 0) {
      this.failAfterPayingTimes--;
      throw new Error("timeout after payment");
    }
    return { paymentNumber: this.payments.get(request.reference)! };
  }
}

async function withApp(run: (app: { controller: ExpenseClaimController; client: Client; payroll: FakePayroll }) => Promise<void>) {
  const payroll = new FakePayroll();
  const flow = new ExpenseClaimFlow(payroll);
  const registry = new Registry([flow]);
  const dir = await mkdtemp(join(tmpdir(), "claims-test-"));
  const cache = openBlobCache({ directory: dir, maxBytes: 64 << 20 });
  const worker = new Worker(registry, cache, { serverAddress });
  const client = new Client(registry, cache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
    await run({ controller: new ExpenseClaimController(client, flow, { financeDirectorId: "fd" }), client, payroll });
  } finally {
    await worker.close();
    await client.close();
    cache.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const newClaim = (amountUsd: number) => ({
  claimNumber: `C-${randomUUID()}`, employee: "alice", manager: "bob", amountUsd, description: "test",
});

async function until<T>(read: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined) return v;
    if (performance.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 100));
  }
}
const waitStatus = (c: ExpenseClaimController, n: string, status: string) =>
  until(async () => { const s = await c.getClaimState(n); return s?.status === status ? s : undefined; });

test("small claim is approved automatically and paid once", async () => {
  await withApp(async ({ controller, payroll }) => {
    const claim = newClaim(500);
    assert.equal((await controller.submitClaim(claim)).kind, "accepted");
    assert.equal((await controller.submitClaim(claim)).kind, "accepted"); // duplicate attaches
    const s = await waitStatus(controller, claim.claimNumber, "PAID");
    assert.equal(s.decision?.decidedBy, "AUTOMATIC");
    assert.ok(s.paymentNumber);
    assert.equal(payroll.payments.size, 1);
  });
});

test("manager decision, concurrent decisions, wrong actor", async () => {
  await withApp(async ({ controller, payroll }) => {
    const claim = newClaim(501);
    await controller.submitClaim(claim);
    const s = await waitStatus(controller, claim.claimNumber, "PENDING_MANAGER");
    assert.deepEqual(s.awaitingDecisionFrom, { role: "MANAGER", person: "bob" });
    assert.deepEqual(await controller.decideClaim(claim.claimNumber, "MANAGER", "mallory", true), { accepted: false, reason: "NOT_AUTHORIZED" });
    assert.deepEqual(await controller.decideClaim(claim.claimNumber, "FINANCE_DIRECTOR", "fd", true), { accepted: false, reason: "NOT_THIS_DECIDERS_TURN" });
    const [a, b] = await Promise.all([
      controller.decideClaim(claim.claimNumber, "MANAGER", "bob", true, "ok"),
      controller.decideClaim(claim.claimNumber, "MANAGER", "bob", false, "no"),
    ]);
    assert.equal([a, b].filter((r) => r.accepted).length, 1);
    const loser = [a, b].find((r) => !r.accepted)!;
    assert.equal(loser.accepted, false);
    const final = await until(async () => {
      const x = await controller.getClaimState(claim.claimNumber);
      return x && (x.status === "PAID" || x.status === "REJECTED") ? x : undefined;
    });
    assert.equal(final.decision?.decidedBy, "MANAGER");
    assert.equal(final.status === "PAID", final.decision?.outcome === "APPROVED");
    assert.equal(payroll.payments.size, final.status === "PAID" ? 1 : 0);
    // A decision after completion is not accepted.
    assert.equal((await controller.decideClaim(claim.claimNumber, "MANAGER", "bob", true)).accepted, false);
  });
});

test("manager timeout escalates; only finance director counts; payroll timeout after paying pays once", async () => {
  await withApp(async ({ controller, client, payroll }) => {
    payroll.failAfterPayingTimes = 2;
    const claim = newClaim(1200);
    await controller.submitClaim(claim);
    await waitStatus(controller, claim.claimNumber, "PENDING_MANAGER");
    await until(async () => {
      try {
        await client.skipTimer(claimFlowId(claim.claimNumber), StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
        return true;
      } catch { return undefined; }
    });
    const s = await waitStatus(controller, claim.claimNumber, "PENDING_FINANCE_DIRECTOR");
    assert.deepEqual(s.awaitingDecisionFrom, { role: "FINANCE_DIRECTOR", person: "fd" });
    assert.deepEqual(await controller.decideClaim(claim.claimNumber, "MANAGER", "bob", true), { accepted: false, reason: "NOT_THIS_DECIDERS_TURN" });
    assert.deepEqual(await controller.decideClaim(claim.claimNumber, "FINANCE_DIRECTOR", "fd", true, "fine"), { accepted: true });
    const paid = await waitStatus(controller, claim.claimNumber, "PAID");
    assert.equal(paid.decision?.decidedBy, "FINANCE_DIRECTOR");
    assert.equal(paid.paymentNumber, "PAY-1");
    assert.equal(payroll.payments.size, 1);
    assert.ok(payroll.calls.length >= 3);
  });
});

test("finance director rejection ends the claim", async () => {
  await withApp(async ({ controller, client }) => {
    const claim = newClaim(900);
    await controller.submitClaim(claim);
    await waitStatus(controller, claim.claimNumber, "PENDING_MANAGER");
    await until(async () => {
      try {
        await client.skipTimer(claimFlowId(claim.claimNumber), StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
        return true;
      } catch { return undefined; }
    });
    await waitStatus(controller, claim.claimNumber, "PENDING_FINANCE_DIRECTOR");
    await controller.decideClaim(claim.claimNumber, "FINANCE_DIRECTOR", "fd", false, "no");
    const s = await waitStatus(controller, claim.claimNumber, "REJECTED");
    assert.equal(s.decision?.comment, "no");
    assert.equal(s.paymentNumber, undefined);
  });
});
