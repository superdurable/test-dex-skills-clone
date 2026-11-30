import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { startDexApplication } from "../src/application.js";
import { MarkingController } from "../src/controller.js";
import type { Sheet } from "../src/grading-flow.js";
import type { ScoreSheet } from "../src/scoring-service.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

// A scoring service that holds every call until the test opens the gate.
let gateOpen = false;
let waiters: Array<() => void> = [];
const inFlight = new Map<string, number>();
let maxInFlight = 0;
const scoreSheet: ScoreSheet = async (request) => {
  // grading-marking-session-<session>-<sheet>: count concurrency per session.
  const session = request.gradingNumber.slice(0, request.gradingNumber.length - request.sheetId.length);
  inFlight.set(session, (inFlight.get(session) ?? 0) + 1);
  maxInFlight = Math.max(maxInFlight, inFlight.get(session) ?? 0);
  try {
    if (!gateOpen) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
    return { score: 42, maxScore: 100 };
  } finally {
    inFlight.set(session, (inFlight.get(session) ?? 1) - 1);
  }
};
function closeGate(): void { gateOpen = false; maxInFlight = 0; }
function openGate(): void { gateOpen = true; waiters.forEach((w) => w()); waiters = []; }

const sheets = (prefix: string, count: number): Sheet[] =>
  Array.from({ length: count }, (_, i) => ({ sheetId: `${prefix}-${i}`, scanRef: `scan://${prefix}/${i}` }));

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let app: Awaited<ReturnType<typeof startDexApplication>>;
let controller: MarkingController;
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "marking-"));
  app = await startDexApplication({ serverAddress, blobCacheDirectory: dir, scoreSheet });
  controller = new MarkingController(app.client, app.sessionFlow);
});
after(async () => {
  openGate();
  await app.stop();
  await rm(dir, { recursive: true, force: true });
});

test("grades at most 10 at once, counts, ends by itself, then refuses", async () => {
  closeGate();
  const session = `s-${randomUUID()}`;
  assert.deepEqual(await controller.startSession(session, sheets("a", 25)), { status: "started" });
  assert.deepEqual(await controller.startSession(session, sheets("a", 25)), { status: "started" }); // same request attaches
  const view = await eventually(() => controller.getSessionView(session), (v) => v?.counts.grading === 10);
  assert.deepEqual(view?.counts, { waiting: 15, grading: 10, graded: 0, failed: 0 });
  assert.equal((await controller.submitSheet(session, { sheetId: "late", scanRef: "x" })).status, "accepted");
  openGate();
  const summary = await controller.waitForSessionEnd(session, 30_000);
  assert.deepEqual(summary, { graded: 26, failed: 0 });
  assert.ok(maxInFlight <= 10, `max concurrent ${maxInFlight}`);
  const ended = await controller.getSessionView(session);
  assert.deepEqual(ended, { state: "ended", counts: { waiting: 0, grading: 0, graded: 26, failed: 0 } });
  assert.equal((await controller.submitSheet(session, { sheetId: "after", scanRef: "x" })).status, "session-ended");
  assert.equal((await controller.submitSheet("nope", { sheetId: "x", scanRef: "x" })).status, "unknown-session");
  const grading = await controller.getGrading(`grading-marking-session-${session}-a-3`);
  assert.equal(grading?.status, "graded");
  assert.equal(grading?.score, 42);
});

test("a full session tells the station to send again", async () => {
  closeGate();
  const session = `s-${randomUUID()}`;
  await controller.startSession(session, sheets("f", 2000));
  const view = await eventually(() => controller.getSessionView(session), (v) => v?.counts.grading === 10, 120_000);
  assert.equal(view?.counts.waiting, 1990);
  const results = await Promise.all(sheets("g", 30).map((s) => controller.submitSheet(session, s)));
  let accepted = results.filter((r) => r.status === "accepted").length;
  assert.ok(results.every((r) => r.status === "accepted" || r.status === "full-send-again-later" || r.status === "busy-send-again-later"));
  // A station told "busy" sends again; the limit stays exact.
  for (const [i, r] of results.entries()) {
    if (r.status === "busy-send-again-later") {
      accepted += (await controller.submitSheet(session, sheets("g", 30)[i]!)).status === "accepted" ? 1 : 0;
    }
  }
  assert.equal(accepted, 10);
  assert.equal((await controller.getSessionView(session))?.counts.waiting, 2000);
  assert.equal((await controller.startSession(`x-${randomUUID()}`, sheets("h", 2001))).status, "invalid-first-batch");
  openGate();
  assert.deepEqual(await controller.waitForSessionEnd(session, 500_000), { graded: 2010, failed: 0 });
});

test("every accepted sheet is graded even when sent as the session runs dry", async () => {
  openGate();
  const session = `s-${randomUUID()}`;
  await controller.startSession(session, sheets("r", 1));
  let accepted = 1;
  for (let i = 0; i < 300; i++) {
    const result = await controller.submitSheet(session, { sheetId: `r-late-${i}`, scanRef: "x" });
    if (result.status === "accepted") accepted++;
    else assert.equal(result.status, "session-ended");
  }
  const summary = await controller.waitForSessionEnd(session, 30_000);
  assert.equal(summary?.graded, accepted);
});
