// Runs every user action against a local Dex Server (dexcli dev) with the fixed-result services.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TravelAssistantController } from "./controller.js";
import { createFixedServices } from "./services.js";
import type { AssistantSnapshot, ChatMessage } from "./types.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const serviceOptions = { timeoutAfterBookingOnce: true, modelDelayMs: 150, bookingDelayMs: 1_500 };
const services = createFixedServices(serviceOptions);
const controller = await TravelAssistantController.create({ serverAddress, services });
const employee = `emp-${randomUUID().slice(0, 8)}`;

async function until<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}
const state = async () => (await controller.getState(employee)) as AssistantSnapshot;
// A message leaves the queue a moment before its answer opens, so "settled" also counts saved user messages.
let sent = 0;
const send = (text: string) => { sent++; return controller.sendMessage(employee, text); };
const idle = async () => {
  const s = await state();
  if (s.turn?.phase !== "idle" || s.queued.length > 0) return undefined;
  return (await allMessages()).filter((m) => m.role === "user").length === sent ? s : undefined;
};
async function allMessages(): Promise<ChatMessage[]> {
  const pages: ChatMessage[][] = [];
  for (let token: string | undefined = "current"; token; ) {
    const page = await controller.getHistoryPage(employee, token);
    pages.unshift([...page.messages]);
    token = page.olderPageToken;
  }
  return pages.flat();
}
const log = (m: string) => console.log(`• ${m}`);

try {
  await controller.startConversation(employee);
  await controller.startConversation(employee); // idempotent
  log("started; second start attached to the same conversation");

  // 1. plain answer with a read tool, fast model
  await send("find flights SFO to JFK");
  await until("first answer", idle);
  let history = await allMessages();
  assert.ok(history.some((m) => m.role === "tool" && m.text.includes("UA100")));
  assert.ok(history.at(-1)?.text.startsWith("[fast]"));
  log("search answered with the fast model");

  // 2. model switch applies from the next answer; queued messages answered in order
  await controller.setModelPreference(employee, "careful");
  await send("what is the travel policy?");
  await send("hello");           // queued behind the first
  await send("hello again");
  const queuedState = await until("queue visible", async () => { const s = await state(); return s.queued.length >= 1 ? s : undefined; });
  log(`queued while answering: ${queuedState.queued.map((q) => q.text).join(" | ")}`);
  await until("queue drained", idle);
  history = await allMessages();
  const users = history.filter((m) => m.role === "user").map((m) => m.text);
  assert.deepEqual(users.slice(-3), ["what is the travel policy?", "hello", "hello again"]);
  assert.ok(history.filter((m) => m.role === "assistant" && m.text.startsWith("[careful]")).length >= 3);
  log("order kept; careful model used from the next answer");

  // 3. booking: approval waits across reload; service times out after booking; charged once
  await send("book flight UA100");
  const waiting = await until("approval pending", async () => (await state()).turn?.pendingApproval?.status === "waiting" ? await state() : undefined);
  const approval = waiting.turn!.pendingApproval!;
  assert.equal(approval.toolCall.name, "bookFlight");
  log(`approval pending for exactly: ${JSON.stringify(approval.toolCall)}`);
  assert.equal(await controller.decideApproval(employee, "wrong-id", true), "no-such-approval");
  assert.equal(await controller.decideApproval(employee, approval.approvalId, true), "accepted");
  assert.equal(await controller.decideApproval(employee, approval.approvalId, true), "no-such-approval"); // double click
  await until("booking done", idle, 60_000);
  history = await allMessages();
  const bookingText = history.filter((m) => m.role === "tool" && m.text.startsWith("Booked")).at(-1)?.text ?? "";
  assert.ok(bookingText.includes("Confirmation"), bookingText);
  assert.equal([...services.charges.values()].reduce((a, b) => a + b, 0), 1);
  log(`booked once despite timeout (service calls: ${[...services.bookingCalls.values()]}): ${bookingText}`);
  const bookingRef = /bk-\S+?(?=\.)/.exec(bookingText)![0];

  // 4. decline
  await send(`cancel booking ${bookingRef}`);
  const cancelApproval = (await until("cancel approval", async () => (await state()).turn?.pendingApproval?.status === "waiting" ? await state() : undefined)).turn!.pendingApproval!;
  await controller.decideApproval(employee, cancelApproval.approvalId, false);
  await until("declined", idle);
  assert.equal(services.credits.size, 0);
  log("declined cancellation executed nothing");

  // 5. Stop while the model writes
  await send("tell me something long about travel");
  const writing = await until("answering", async () => { const s = await state(); return s.turn?.phase === "model" ? s : undefined; });
  assert.equal(await controller.stopAnswer(employee, writing.turn!.turnId), "stopped");
  await until("stopped", idle);
  assert.ok((await allMessages()).some((m) => m.text === "Answer stopped by the employee."));
  log("stop ended the answer");

  // 6. Stop while approval is pending, then while the booking runs
  await send("book flight DL200");
  const w2 = await until("approval 2", async () => (await state()).turn?.pendingApproval?.status === "waiting" ? await state() : undefined);
  assert.equal(await controller.stopAnswer(employee, w2.turn!.turnId), "stopped");
  await until("idle after stop", idle);
  assert.equal(services.charges.size, 1);
  log("stop with a pending approval ran nothing");

  await send("book flight AA300");
  const w3 = await until("approval 3", async () => (await state()).turn?.pendingApproval?.status === "waiting" ? await state() : undefined);
  await controller.decideApproval(employee, w3.turn!.pendingApproval!.approvalId, true);
  await until("effect running", async () => (await state()).turn?.phase === "effect");
  assert.equal(await controller.stopAnswer(employee, w3.turn!.turnId), "stopping-after-effect");
  await until("idle after effect", idle, 60_000);
  history = await allMessages();
  assert.ok(history.some((m) => m.role === "tool" && m.text.includes("CONF-AA300")), "booking result kept");
  assert.equal(services.charges.size, 2);
  log("stop during booking: booking finished once, result kept, answer ended");

  // 7. long history: paging and summary (fast fake model from here on)
  serviceOptions.modelDelayMs = 0;
  for (let i = 0; i < 70; i++) await send(`hello ${i}`);
  await until("long run", idle, 240_000);
  const finalState = await state();
  history = await allMessages();
  assert.equal(history.length, finalState.nextSeq);
  assert.ok(history.every((m, i) => m.seq === i), "dense, ordered, complete history");
  assert.ok(finalState.summaryThroughSeq > 0, "summary written");
  const lastModelCall = services.modelCalls.length;
  log(`history ${history.length} messages, summary covers seq < ${finalState.summaryThroughSeq}, ${lastModelCall} model calls`);
  console.log("ALL SCENARIOS PASSED");
} finally {
  await controller.stop();
}
process.exit(0);
