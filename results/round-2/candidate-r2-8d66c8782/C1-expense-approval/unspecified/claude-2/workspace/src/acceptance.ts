// Real-Server acceptance run. Start `dexcli dev` first and pass its Server address:
//   DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npm run acceptance
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { startExpenseClaimApp } from "./app.js";
import type { ClaimView } from "./controller.js";
import type { PayrollService } from "./services.js";

/** Payroll fake: records every call, pays once per reference, and can time out after paying. */
class RecordingPayroll implements PayrollService {
  public readonly calls: string[] = [];
  public readonly paid = new Map<string, string>();
  public timeoutAfterPayingFirstCall = false;
  public downCalls = 0;

  public async reimburse(request: { reference: string }): Promise<{ paymentNumber: string }> {
    this.calls.push(request.reference);
    if (this.downCalls > 0) {
      this.downCalls--;
      throw new Error("payroll unavailable");
    }
    if (!this.paid.has(request.reference)) {
      this.paid.set(request.reference, `PAY-${this.paid.size + 1000}`);
      if (this.timeoutAfterPayingFirstCall) {
        throw new Error("timeout after the payment was made");
      }
    }
    return { paymentNumber: this.paid.get(request.reference)! };
  }
}

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const payroll = new RecordingPayroll();
const cacheDirectory = await mkdtemp(join(tmpdir(), "expense-claims-"));
const app = await startExpenseClaimApp({ serverAddress, blobCacheDirectory: cacheDirectory, financeDirector: "fiona", payroll });
const { controller, client } = app;

async function until(claimNumber: string, ok: (view: ClaimView) => boolean, what: string): Promise<ClaimView> {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) {
    const view = await controller.getClaim(claimNumber);
    if (view !== undefined && ok(view)) {
      return view;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${what} on ${claimNumber}`);
}

function claim(amountUsd: number) {
  return { claimNumber: `C-${randomUUID().slice(0, 8)}`, employee: "erin", manager: "mark", amountUsd, description: "conference travel" };
}

try {
  // 1. 500 USD or less: approved automatically and paid.
  const small = claim(500);
  assert.deepEqual(await controller.submitClaim(small), { submitted: true });
  assert.deepEqual(await controller.submitClaim(small), { submitted: true }); // same request retried: attaches to the same run
  const paidSmall = await until(small.claimNumber, (v) => v.state === "paid", "paid");
  assert.equal(paidSmall.decision?.source, "automatic");
  assert.match(paidSmall.payrollPaymentNumber ?? "", /^PAY-/);

  // 2. Larger claim: manager decides; two simultaneous decisions, only one counts.
  const mid = claim(501);
  await controller.submitClaim(mid);
  const waiting = await until(mid.claimNumber, (v) => v.state === "awaiting_manager", "awaiting manager");
  assert.deepEqual(waiting.waitingFor, { role: "manager", person: "mark" });
  assert.deepEqual(await controller.managerDecides(mid.claimNumber, "mallory", "approved"), { accepted: false, reason: "not_authorized" });
  const [a, b] = await Promise.all([
    controller.managerDecides(mid.claimNumber, "mark", "approved", "ok"),
    controller.managerDecides(mid.claimNumber, "mark", "rejected", "no"),
  ]);
  assert.equal([a, b].filter((r) => r.accepted).length, 1, "exactly one decision counts");
  const loser = [a, b].find((r) => !r.accepted)!;
  assert.equal(loser.accepted === false && loser.reason, "already_decided");
  const winnerApproved = a.accepted;
  const done = await until(mid.claimNumber, (v) => v.state === (winnerApproved ? "paid" : "rejected"), "final state");
  assert.equal(done.decision?.source, "manager");
  assert.equal(done.decision?.outcome, winnerApproved ? "approved" : "rejected");
  // Late decision on a closed claim is refused.
  assert.equal((await controller.managerDecides(mid.claimNumber, "mark", "approved")).accepted, false);

  // 3. Manager silent for 3 days: skip the Timer. Only the finance director counts afterwards.
  const late = claim(1200);
  await controller.submitClaim(late);
  await until(late.claimNumber, (v) => v.state === "awaiting_manager", "awaiting manager");
  assert.deepEqual(await controller.financeDirectorDecides(late.claimNumber, "fiona", "approved"), { accepted: false, reason: "not_current_decider" });
  await client.skipTimer(`expense-claim-${late.claimNumber}`, StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId("manager-deadline"));
  const escalated = await until(late.claimNumber, (v) => v.state === "awaiting_finance_director", "escalation");
  assert.deepEqual(escalated.waitingFor, { role: "finance_director", person: "fiona" });
  assert.deepEqual(await controller.managerDecides(late.claimNumber, "mark", "approved"), { accepted: false, reason: "not_current_decider" });
  assert.deepEqual(await controller.financeDirectorDecides(late.claimNumber, "mallory", "approved"), { accepted: false, reason: "not_authorized" });
  assert.deepEqual(await controller.financeDirectorDecides(late.claimNumber, "fiona", "rejected", "too high"), { accepted: true });
  const rejected = await until(late.claimNumber, (v) => v.state === "rejected", "rejected");
  assert.equal(rejected.decision?.source, "finance_director");
  assert.equal(rejected.decision?.comment, "too high");
  assert.equal(rejected.payrollPaymentNumber, undefined);

  // 4. Payroll down, then a timeout after it already paid: exactly one payment for the claim.
  payroll.downCalls = 2;
  payroll.timeoutAfterPayingFirstCall = true;
  const flaky = claim(80);
  await controller.submitClaim(flaky);
  const paid = await until(flaky.claimNumber, (v) => v.state === "paid", "paid after retries");
  const reference = `expense-claim-expense-claim-${flaky.claimNumber}`;
  assert.ok(payroll.calls.filter((r) => r === reference).length >= 3, "payroll was retried");
  assert.equal([...payroll.paid.keys()].filter((r) => r === reference).length, 1, "paid once");
  assert.equal(paid.payrollPaymentNumber, payroll.paid.get(reference));

  console.log("acceptance passed");
} finally {
  await app.stop();
  await rm(cacheDirectory, { recursive: true, force: true });
}
