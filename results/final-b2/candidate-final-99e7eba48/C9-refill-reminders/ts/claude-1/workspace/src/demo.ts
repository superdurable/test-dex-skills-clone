// Smoke journey against a running Dex Server (`dexcli dev`). Usage: node dist/demo.js [serverAddress]
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { startReminderApplication } from "./app.js";
import type { SmsRequest } from "./services.js";

const sent: SmsRequest[] = [];
let failNextWithTimeoutAfterSend = true;
const seen = new Set<string>();
const gateway = {
  async send(r: SmsRequest) {
    const duplicate = seen.has(r.reference);
    seen.add(r.reference);
    if (!duplicate) sent.push(r);
    if (failNextWithTimeoutAfterSend) { // simulates "sent, then timed out"
      failNextWithTimeoutAfterSend = false;
      throw new Error("gateway timeout");
    }
    return { status: duplicate ? ("duplicate-dropped" as const) : ("accepted" as const) };
  },
};

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 120; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("condition not reached");
}

const app = await startReminderApplication(process.argv[2] ?? "127.0.0.1:8801", mkdtempSync(join(tmpdir(), "blob-")), gateway);
const c = app.controller;
const tag = `${Date.now()}`; // demo only: unique IDs per run
try {
  // 1. Unreadable time: first reminder right away, despite a gateway timeout after sending.
  const bad = `rx-bad-${tag}`;
  await c.startReminders({ prescriptionId: bad, patientPhone: "+4900000", firstReminderAt: "2026-02-30 25:00 Mars/Base" });
  let s = await until(() => c.getState(bad), (v) => v.remindersSent >= 1);
  console.log("unreadable:", s.scheduleStatus, "sent", s.remindersSent, "gateway deliveries", sent.length);
  // 2. Second reminder after 3 days (skip the real timer), then STOP.
  await app.client.skipTimer(`prescription-reminder-${bad}`, StepExecutionId.of("AwaitReminder", 2), TimerId.byConditionId("next-reminder")).catch((e: unknown) => console.log("skipTimer:", String(e)));
  s = await until(() => c.getState(bad), (v) => v.remindersSent >= 2);
  console.log("after skip: sent", s.remindersSent);
  console.log("stop:", await c.reportStopReply(bad), "refill after:", await c.reportRefill(bad));
  s = await until(() => c.getState(bad), (v) => v.flowStatus !== "running" && v.flowStatus !== "RUNNING");
  console.log("final:", s);

  // 3. Readable future time: nothing is sent yet; refill ends it.
  const ok = `rx-ok-${tag}`;
  await c.startReminders({ prescriptionId: ok, patientPhone: "+4911111", firstReminderAt: "2027-12-01 09:00 Europe/Berlin" });
  await c.reportRefill(ok);
  console.log("future:", await until(() => c.getState(ok), (v) => v.endedBy !== undefined));
} finally {
  await app.stop();
}
