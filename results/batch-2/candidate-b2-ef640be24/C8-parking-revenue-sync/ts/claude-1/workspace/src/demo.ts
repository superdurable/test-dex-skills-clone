// Acceptance scenario against a running Dex Server (for example `dexcli dev`).
//   DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 node dist/demo.js
// Services are fixed-result functions; nothing external is called.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { StepExecutionId, TimerId } from "@superdurable/dex";

import { startParkingExportApplication } from "./main.js";
import { FixedTreasuryLedger, fixedMeterTakings } from "./services.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const ledger = new FixedTreasuryLedger();
const directory = await mkdtemp(join(tmpdir(), "parking-export-"));
const app = await startParkingExportApplication({
  serverAddress,
  blobCacheDirectory: directory,
  meters: fixedMeterTakings,
  ledger,
});
const { controller, client } = app;
const agreementId = `parking-sync-${randomUUID()}`;
const reference = (n: number) => `${agreementId}:export:${n}`;

async function until<T>(label: string, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 120; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`timed out waiting for ${label}`);
}
const state = () => controller.getAgreementState(agreementId);

// Test aid: fire the real 6-hour Timer of the waiting slot (the business duration stays 6 hours).
async function fireIntervalTimer(): Promise<void> {
  const flowState = await until(
    "slot wait",
    () => client.getFlowState(agreementId),
    (s) => s.activeStepExecutions.some((step) => step.stepExecutionId.startsWith("AwaitExportSlot") && step.phase === "waiting"),
  );
  const slot = flowState.activeStepExecutions.find((step) => step.stepExecutionId.startsWith("AwaitExportSlot"))!;
  const [stepType, number] = slot.stepExecutionId.split("-");
  await client.skipTimer(agreementId, StepExecutionId.of(stepType!, Number(number)), TimerId.byConditionId("export-interval"));
}

try {
  await controller.startAgreement(agreementId, 4);
  await controller.startAgreement(agreementId, 4); // repeated start attaches to the same agreement
  await until("agreement initialized", state, (s) => s.totalExports === 4);
  ledger.rejectedReferences.add(reference(2));
  ledger.rejectedReferences.add(reference(3));

  // Export 1: operator "export now".
  console.log("exportNow:", await controller.exportNow(agreementId));
  await until("export 1 done", state, (s) => s.doneExports === 1);

  // Export 2: operator "export now" again; the ledger rejects it three times.
  console.log("exportNow:", await controller.exportNow(agreementId));
  // Export 3: the 6-hour Timer fires; also rejected. Failures are independent.
  await fireIntervalTimer();
  const failed = await until("two failed exports", state, (s) => s.failedExportsAwaitingDecision.length === 2);
  console.log("awaiting decision:", failed.failedExportsAwaitingDecision.map((f) => `${f.exportNumber}: ${f.reason}`));
  assert.equal(failed.doneExports, 1);

  // The operator fixes the ledger problem for export 2 only, then decides each failure on its own.
  ledger.rejectedReferences.delete(reference(2));
  console.log("retry 2:", await controller.retryFailedExport(agreementId, 2));
  console.log("retry 2 again:", await controller.retryFailedExport(agreementId, 2)); // rejected: already decided
  console.log("skip 3:", await controller.skipFailedExport(agreementId, 3));
  await until("failures resolved", state, (s) => s.failedExportsAwaitingDecision.length === 0 && s.doneExports === 3);

  // Last export: the operator skips it; the agreement ends once every export is booked or skipped.
  console.log("skipNext:", await controller.skipNextExport(agreementId));
  const final = await until("agreement closed", state, (s) => s.flowStatus !== "running");
  console.log("final:", final);
  assert.equal(final.flowStatus, "completed");
  assert.equal(final.doneExports, 4);
  assert.equal(final.bookedExports, 2);
  assert.equal(final.skippedExports, 2);
  assert.deepEqual([...ledger.bookings.keys()].sort(), [reference(1), reference(2)]);
  console.log("OK");
} finally {
  await app.stop();
  await rm(directory, { recursive: true, force: true });
}
