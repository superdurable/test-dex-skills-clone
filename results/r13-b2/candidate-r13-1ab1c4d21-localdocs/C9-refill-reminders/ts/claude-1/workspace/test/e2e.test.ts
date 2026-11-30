import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startDexApplication } from "../src/app.ts";
import { ReminderController } from "../src/controller.ts";

const sms = process.env.DEX_TEST_SERVICES_URL!;
const server = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await f(); if (ok(v)) return v; if (Date.now() > end) throw new Error("timeout " + JSON.stringify(v)); await sleep(300); }
}

test("unreadable time sends at once, survives gateway timeout without duplicate, stops on refill", async () => {
  const app = await startDexApplication(server, sms, await mkdtemp(join(tmpdir(), "t-")));
  try {
    const c = new ReminderController(app.client, app.flow);
    const id = randomUUID();
    await fetch(`${sms}/_control/faults`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "sms", endpoint: "send_text", mode: "timeout_after_apply", count: 1, match: { reference: `rx-${id}-reminder-0` } }) });
    await c.startReminders({ prescriptionId: id, phoneNumber: "+4915100000", firstReminderAt: "next tuesday-ish" });
    const s = await until(() => c.getState(id), (v) => v.remindersSent >= 1);
    assert.equal(s.chosenTimeUnreadable, true);
    assert.equal(s.remindersSent, 1);
    const ended = await c.refill(id);
    assert.equal(ended.endedBy, "refilled");
    assert.equal((await c.replyStop(id)).endedBy, "refilled");
    await sleep(1500);
    const f = await c.getState(id);
    assert.equal(f.remindersSent, 1);
    assert.equal(f.status, "closed");
  } finally { await app.stop(); }
});

test("future time waits; stop ends it", async () => {
  const app = await startDexApplication(server, sms, await mkdtemp(join(tmpdir(), "t-")));
  try {
    const c = new ReminderController(app.client, app.flow);
    const id = randomUUID();
    await c.startReminders({ prescriptionId: id, phoneNumber: "+1", firstReminderAt: "2099-12-01 09:00 Europe/Berlin" });
    await c.startReminders({ prescriptionId: id, phoneNumber: "+1", firstReminderAt: "2099-12-01 09:00 Europe/Berlin" }); // idempotent
    await sleep(1500);
    const s = await c.getState(id);
    assert.equal(s.remindersSent, 0); assert.equal(s.chosenTimeUnreadable, false);
    assert.equal(s.nextReminderAt, "2099-12-01T08:00:00.000Z");
    assert.equal((await c.replyStop(id)).endedBy, "stop-reply");
  } finally { await app.stop(); }
});
