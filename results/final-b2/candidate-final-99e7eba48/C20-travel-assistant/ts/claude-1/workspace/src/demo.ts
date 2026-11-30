// End-to-end scenario against a local Dex Server: npm run demo (DEX_FLOW_SERVICE_ADDRESS=host:port).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { startTravelApp } from "./app.js";
import { FakeTravelServices } from "./services.js";

const services = new FakeTravelServices({ bookTimeoutsAfterBooking: 1, modelDelayMs: 150 });
const app = await startTravelApp({ services });
const c = app.controller;
const employee = `e-${randomUUID().slice(0, 8)}`;
const send = (text: string) => c.sendMessage(employee, randomUUID(), text);
const idle = (view: { snapshot: { turn: { status: string } | null; queued: readonly unknown[]; approval: unknown } }) =>
  view.snapshot.turn?.status === "idle" && view.snapshot.queued.length === 0 && !view.snapshot.approval;
try {
  await c.startConversation(employee);
  await c.startConversation(employee); // idempotent

  // 1. Queue order + model switch applies from the next answer.
  await c.setModel(employee, "careful");
  await send("hello one");
  await c.setModel(employee, "fast");
  await send("hello two");
  let view = await c.waitUntil(employee, (v) => idle(v) && v.snapshot.nextSeq >= 4);
  const msgs = [...view.newestPage.messages].reverse();
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(msgs[1]!.model, "careful");
  assert.equal(msgs[3]!.model, "fast");
  console.log("ok: queue order and model switch");

  // 2. Booking needs approval; service times out after booking; charged exactly once.
  await send("please book a flight");
  view = await c.waitUntil(employee, (v) => v.snapshot.approval !== null);
  const approval = view.snapshot.approval!;
  console.log("waiting approval:", approval.description);
  await send("queued while waiting");
  const reload = await c.getState(employee); // "reload": approval and queue survive
  assert.equal(reload.snapshot.approval?.approvalId, approval.approvalId);
  assert.equal(reload.snapshot.queued.length, 1);
  assert.equal(services.bookCalls.length, 0, "nothing charged before approval");
  await c.decideApproval(employee, approval.approvalId, true);
  await c.waitUntil(employee, idle, 60_000);
  assert.equal(services.bookings.size, 1);
  assert.ok(services.bookCalls.length >= 2, "retried after timeout");
  assert.equal(new Set(services.bookCalls).size, 1, "one reference for every attempt");
  console.log("ok: approval, timeout-after-booking retried with same reference, one booking");

  // 3. Declined cancellation does not run.
  await send("cancel my booking");
  view = await c.waitUntil(employee, (v) => v.snapshot.approval !== null);
  await c.decideApproval(employee, view.snapshot.approval!.approvalId, false);
  await c.waitUntil(employee, idle);
  assert.equal(services.cancelCalls.length, 0);
  console.log("ok: declined cancellation not executed");

  // 4. Stop mid-answer ends it; the next queued message is still answered.
  await send("a long answer please, hello hello hello hello hello hello hello hello hello hello");
  view = await c.waitUntil(employee, (v) => v.snapshot.turn?.status === "answering");
  await c.stop(employee, view.snapshot.turn!.turnId);
  await send("after stop");
  view = await c.waitUntil(employee, (v) => idle(v) && v.newestPage.messages[0]?.text.includes("Hello") === true);
  const texts = view.newestPage.messages.map((m) => m.text);
  assert.ok(texts.includes("The employee stopped this answer."));
  console.log("ok: stop");

  // 5. Stop while a booking has started: result is kept.
  await send("book it again");
  view = await c.waitUntil(employee, (v) => v.snapshot.approval !== null);
  await c.decideApproval(employee, view.snapshot.approval!.approvalId, true);
  await c.stop(employee);
  view = await c.waitUntil(employee, idle, 60_000);
  assert.ok(view.newestPage.messages.some((m) => m.role === "tool" && m.text.includes("booked")), "booking result kept");
  console.log("ok: stop after approval keeps booking result");

  // 6. History paging and summary.
  services.options.modelDelayMs = 0;
  for (let i = 0; i < 40; i++) await send(`bulk ${i}`);
  view = await c.waitUntil(employee, (v) => idle(v) && v.snapshot.nextSeq > 100, 120_000).catch(async (e) => { console.log(JSON.stringify((await c.getState(employee)).snapshot)); throw e; });
  assert.ok(view.snapshot.summarizedThrough > 0 && view.snapshot.summary.length > 0);
  let page = view.newestPage;
  let total = 0;
  const pages: string[] = [];
  for (;;) {
    total += page.messages.length;
    pages.push(page.chunkKey);
    if (!page.olderChunkKey) break;
    page = await c.getHistoryPage(employee, page.olderChunkKey);
  }
  assert.equal(total, view.snapshot.nextSeq, "full history readable page by page");
  console.log(`ok: ${total} messages in ${pages.length} pages; summarized through ${view.snapshot.summarizedThrough}`);
} finally {
  await app.stop();
}
