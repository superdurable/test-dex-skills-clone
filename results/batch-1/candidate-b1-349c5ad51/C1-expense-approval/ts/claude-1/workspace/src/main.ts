// Wires Registry, Worker, Client, and controller, then walks the process end to end.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client, Registry, StepExecutionId, TimerId, Worker, openBlobCache } from "@superdurable/dex";

import { ExpenseClaimController } from "./controller.js";
import { MANAGER_DEADLINE_TIMER_ID, ExpenseClaimFlow } from "./expense-claim-flow.js";
import { fixedPayrollService } from "./payroll.js";

export async function startExpenseApplication(serverAddress: string, blobCacheDirectory: string) {
  const flow = new ExpenseClaimFlow(fixedPayrollService);
  const registry = new Registry([flow]);
  const blobCache = openBlobCache({ directory: blobCacheDirectory, maxBytes: 64 << 20 });
  const worker = new Worker(registry, blobCache, { serverAddress });
  try {
    await worker.start();
    await worker.waitPullRegistered({ timeoutMs: 30_000 });
  } catch (failure) {
    await worker.close();
    blobCache.close();
    throw failure;
  }
  const client = new Client(registry, blobCache, { serverAddress });
  const controller = new ExpenseClaimController(client, flow);
  async function stop(): Promise<void> {
    await worker.close();
    await client.close();
    blobCache.close();
  }
  return { controller, client, stop };
}

async function demo(): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "expense-"));
  const app = await startExpenseApplication(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801", dir);
  const run = process.argv[2] ?? String(process.pid);
  const base = { employee: "ada", manager: "grace", description: "Conference travel" };
  const show = (label: string, value: unknown) => console.log(label, JSON.stringify(value));
  try {
    const small = await app.controller.submitClaim({ ...base, claimNumber: `S-${run}`, amountUsd: 120 });
    show("small submitted:", small);
    await waitFor(async () => (await app.controller.getClaimState(`S-${run}`))?.status === "PAID");
    show("small final:", await app.controller.getClaimState(`S-${run}`));

    const big = await app.controller.submitClaim({ ...base, claimNumber: `B-${run}`, amountUsd: 900 });
    show("big submitted:", big);
    const [a, b] = await Promise.all([
      app.controller.approveOrRejectAsManager(`B-${run}`, "grace", true, "ok"),
      app.controller.approveOrRejectAsManager(`B-${run}`, "grace", false, "no"),
    ]);
    show("concurrent decisions:", [a, b]);
    // Exactly one of the two simultaneous decisions counts; the final state follows the winner.
    await waitFor(async () => {
      const status = (await app.controller.getClaimState(`B-${run}`))?.status;
      return status === "PAID" || status === "REJECTED";
    });
    show("big final:", await app.controller.getClaimState(`B-${run}`));

    const late = await app.controller.submitClaim({ ...base, claimNumber: `E-${run}`, amountUsd: 700 });
    show("escalation submitted:", late.status);
    // Test-only: skip the three-day Timer instead of shortening the business deadline.
    await app.client.waitForStepCompletion(`expense-claim-E-${run}`, StepExecutionId.of("EvaluateClaim"), { requestTimeoutMs: 5_000 });
    await waitFor(async () => {
      try {
        await app.client.skipTimer(`expense-claim-E-${run}`, StepExecutionId.of("AwaitManagerDecision"), TimerId.byConditionId(MANAGER_DEADLINE_TIMER_ID));
        return true;
      } catch {
        return false;
      }
    });
    await waitFor(async () => (await app.controller.getClaimState(`E-${run}`))?.status === "AWAITING_FINANCE_DIRECTOR");
    show("after escalation:", await app.controller.getClaimState(`E-${run}`));
    show("late manager:", await app.controller.approveOrRejectAsManager(`E-${run}`, "grace", true));
    show("finance director:", await app.controller.approveOrRejectAsFinanceDirector(`E-${run}`, "fiona", false, "not allowed"));
    await waitFor(async () => (await app.controller.getClaimState(`E-${run}`))?.status === "REJECTED");
    show("escalation final:", await app.controller.getClaimState(`E-${run}`));
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  // Bounded polling of the test harness only, never of Flow logic.
  for (let waited = 0; waited < timeoutMs; waited += 200) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("condition not reached in time");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await demo();
}
