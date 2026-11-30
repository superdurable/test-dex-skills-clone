import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startApp } from "../src/app.js";
import { Controller } from "../src/controller.js";

const services = process.env.DEX_TEST_SERVICES_URL!;
const server = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:28801";

async function until<T>(f: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let v; try { v = await f(); } catch (e) { console.log('ERR', String(e).slice(0, 300)); throw e; }
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 200));
  }
}

test("unreadable time sends right away, survives gateway timeout, STOP ends", async () => {
  const app = await startApp({ serverAddress: server, blobDir: mkdtempSync(join(tmpdir(), "t-")), smsBaseUrl: services });
  try {
    const c = new Controller(app.client, app.flow);
    const id = `rx-${randomUUID()}`;
    await fetch(`${services}/_control/faults`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service: "sms", endpoint: "send_text", mode: "timeout_after_apply", count: 1, match: { reference: `rx-${id}-reminder-0` } }) });
    await c.start({ prescriptionId: id, phoneNumber: "+15550100", firstReminderAt: "next tuesday-ish" });
    const s = await until(async () => { const s = await c.state(id); return s && s.remindersSent === 1 && s; });
    assert.equal(s.chosenTimeUnreadable, true);
    assert.equal(s.remindersActive, true);
    const e = await c.stopReply(id);
    assert.equal(e?.endedBy, "stop-reply");
    const e2 = await c.refill(id);
    assert.equal(e2?.endedBy, "stop-reply"); // first ending wins
    const fin = await until(async () => { const s = await c.state(id); return s?.flowStatus !== "running" && s; });
    assert.equal(fin.remindersSent, 1);
  } finally { await app.stop(); }
});

test("future time waits; refill ends it without sending", async () => {
  const app = await startApp({ serverAddress: server, blobDir: mkdtempSync(join(tmpdir(), "t-")), smsBaseUrl: services });
  try {
    const c = new Controller(app.client, app.flow);
    const id = `rx-${randomUUID()}`;
    await c.start({ prescriptionId: id, phoneNumber: "+15550101", firstReminderAt: "2026-12-25 09:00 Europe/Berlin" });
    await until(async () => (await c.state(id))?.firstReminderDueAt);
    const s = await c.state(id);
    assert.equal(s?.firstReminderDueAt, "2026-12-25T08:00:00.000Z");
    assert.equal(s?.remindersSent, 0);
    const e = await c.refill(id);
    assert.equal(e?.endedBy, "refilled");
    const fin = await until(async () => { const s = await c.state(id); return s?.flowStatus !== "running" && s; });
    assert.equal(fin.remindersSent, 0);
  } finally { await app.stop(); }
});

test("second reminder follows the 3-day timer; each reminder sent once", async () => {
  const app = await startApp({ serverAddress: server, blobDir: mkdtempSync(join(tmpdir(), "t-")), smsBaseUrl: services });
  try {
    const c = new Controller(app.client, app.flow);
    const id = `rx-${randomUUID()}`;
    await c.start({ prescriptionId: id, phoneNumber: "+15550102", firstReminderAt: "garbage" });
    await until(async () => { const s = await c.state(id); return s && s.remindersSent === 1 && s; });
    const s1 = await c.state(id);
    assert.ok(Date.parse(s1!.nextReminderAt!) - Date.parse(s1!.firstReminderDueAt!) === 3 * 86_400_000);
    await until(async () => { try { await app.client.skipTimer(id, { stepType: "AwaitReminder", number: 2 }, { conditionId: "reminder-due" }); return true; } catch { return false; } });
    const s2 = await until(async () => { const s = await c.state(id); return s && s.remindersSent === 2 && s; });
    assert.notEqual(s2.lastMessageId, s1!.lastMessageId);
    await c.refill(id);
  } finally { await app.stop(); }
});
