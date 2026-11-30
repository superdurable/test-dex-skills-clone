// Real-server check: run `dexcli dev`, then `npm run verify -- <server-address>`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { startApplication } from "./app.js";
import type { SmsGateway, SmsRequest } from "./external.js";
import { parseFirstReminder } from "./schedule.js";

const sent: SmsRequest[] = [];
let failNext = 0;
const gateway: SmsGateway = {
  async send(request) {
    if (failNext > 0) { failNext--; throw new Error("gateway timeout"); }
    sent.push(request);
    return { status: "accepted" };
  },
};

// Parser
const berlin = parseFirstReminder("2026-12-01 09:00 Europe/Berlin");
assert.ok(berlin.readable && berlin.instantMs === Date.UTC(2026, 11, 1, 8, 0));
assert.ok(parseFirstReminder("2026-03-29 02:30 Europe/Berlin").readable); // DST gap
const overlap = parseFirstReminder("2026-10-25 02:30 Europe/Berlin");
assert.ok(overlap.readable && overlap.instantMs === Date.UTC(2026, 9, 25, 0, 30)); // earlier occurrence
for (const bad of ["", "tomorrow", "2026-02-30 09:00 Europe/Berlin", "2026-12-01 25:00 Europe/Berlin", "2026-12-01 09:00 Mars/Base", "2026-12-01 09:00"]) {
  assert.equal(parseFirstReminder(bad).readable, false, bad);
}

const address = process.argv[2] ?? "127.0.0.1:8801";
const dir = await mkdtemp(join(tmpdir(), "reminders-"));
const app = await startApplication(address, dir, gateway);
const { controller, client } = app;
const waitFor = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error("condition not reached");
};
const flowIdFor = (id: string) => `refill-reminders-${id}`;
const skip = (id: string, n: number) => client.skipTimer(flowIdFor(id), StepExecutionId.of("AwaitReminder", n), TimerId.byConditionId("next-reminder"));
try {
  const run = randomUUID().slice(0, 8);
  // 1. Unreadable time: first reminder right away, flagged; STOP ends it and says why.
  const bad = `bad-${run}`;
  await controller.startReminders({ prescriptionId: bad, patientPhone: "+10000000001", firstReminderAt: "next tuesday-ish" });
  await waitFor(async () => (await controller.getState(bad))?.sentCount === 1);
  let s = (await controller.getState(bad))!;
  assert.equal(s.firstReminderReadable, false);
  assert.ok(s.unreadableReason);
  assert.equal(sent.filter((r) => r.reference === `${flowIdFor(bad)}:reminder:1`).length, 1);
  s = (await controller.recordStopReply(bad))!;
  assert.deepEqual([s.status, s.endReason], ["ended", "STOPPED"]);
  assert.equal((await controller.recordRefill(bad))!.endReason, "STOPPED"); // first end wins, no failure

  // 2. Readable future time: nothing sent yet; skip the timer; gateway timeouts are retried with one reference; then refill.
  const ok = `ok-${run}`;
  await controller.startReminders({ prescriptionId: ok, patientPhone: "+10000000002", firstReminderAt: "2099-12-01 09:00 Europe/Berlin" });
  assert.equal(await controller.startReminders({ prescriptionId: ok, patientPhone: "+10000000002", firstReminderAt: "2099-12-01 09:00 Europe/Berlin" }), "started"); // same request id: attaches
  await waitFor(async () => (await controller.getState(ok)) !== undefined);
  assert.equal((await controller.getState(ok))!.sentCount, 0);
  failNext = 1;
  await skip(ok, 1);
  await waitFor(async () => (await controller.getState(ok))?.sentCount === 1);
  assert.equal(sent.filter((r) => r.reference === `${flowIdFor(ok)}:reminder:1`).length, 1);
  await new Promise((r) => setTimeout(r, 500));
  await skip(ok, 2); // second reminder (3 days later)
  await waitFor(async () => (await controller.getState(ok))?.sentCount === 2);
  const before = sent.length;
  s = (await controller.recordRefill(ok))!;
  assert.deepEqual([s.status, s.endReason, s.sentCount], ["ended", "REFILLED", 2]);
  assert.equal(sent.length, before);
  console.log("verify OK", s);
} finally {
  await app.stop();
  await rm(dir, { recursive: true, force: true });
}
