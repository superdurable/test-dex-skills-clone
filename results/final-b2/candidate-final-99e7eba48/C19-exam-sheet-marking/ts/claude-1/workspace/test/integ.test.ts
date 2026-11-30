import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startDexApplication, type DexApplication } from "../src/application.js";
import { MarkingController } from "../src/controller.js";
import type { ScoringService } from "../src/types.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";

/** Fixed-result scoring that can hold sheets until released and records peak concurrency. */
class GatedScoring implements ScoringService {
  public gated: boolean;
  public running = 0;
  public peak = 0;
  private release!: () => void;
  private gate: Promise<void>;
  public constructor(gated: boolean) {
    this.gated = gated;
    this.gate = new Promise((resolve) => (this.release = resolve));
  }
  public open(): void {
    this.gated = false;
    this.release();
  }
  public async scoreSheet(): Promise<{ score: number }> {
    this.running++;
    this.peak = Math.max(this.peak, this.running);
    try {
      if (this.gated) await this.gate;
      return { score: 80 };
    } finally {
      this.running--;
    }
  }
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, limitMs = 60_000): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function withApp(scoring: ScoringService, run: (c: MarkingController, app: DexApplication) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "marking-test-"));
  const app = await startDexApplication({ serverAddress, blobCacheDirectory: dir, scoring });
  try {
    await run(new MarkingController(app), app);
  } finally {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

test("session grades everything, ends by itself, refuses later sheets, supports lookup and regrade", async () => {
  await withApp(new GatedScoring(false), async (c) => {
    const s = randomUUID();
    assert.equal(await c.startSession(s, ["a", "b", "c"]), "started");
    assert.equal(await c.startSession(s, ["a"]), "session-number-already-used");
    const counts = await until(() => c.getSessionCounts(s), (v) => v?.open === false, "session ends");
    assert.equal(counts?.graded, 3);
    assert.equal(counts?.waiting, 0);
    assert.equal(counts?.grading, 0);
    assert.equal(await c.submitSheet(s, "late"), "session-ended");
    assert.equal(await c.submitSheet("no-such-session", "x"), "session-ended");
    const grading = await c.getGrading(`grading-session-${s}-1`);
    assert.equal(grading?.status, "graded");
    assert.equal(grading?.score, 80);
    assert.equal(await c.regradeSheet(`grading-session-${s}-1`, "r1"), "regrade-started");
    assert.equal(await c.regradeSheet("grading-nope", "r1"), "unknown-grading-number");
    // The regrade is a new run under the same number; it does not change the session counts.
    const regraded = await until(() => c.getGrading(`grading-session-${s}-1`), (g) => g?.isRegrade === true && g.status === "graded", "regrade finishes");
    assert.equal(regraded?.score, 80);
    assert.equal((await c.getSessionCounts(s))?.graded, 3);
  });
});

test("at most 10 graded at once, at most 2000 waiting, nothing lost", async () => {
  const scoring = new GatedScoring(true);
  await withApp(scoring, async (c, app) => {
    const s = randomUUID();
    const first = Array.from({ length: 2000 }, (_, i) => `f${i}`);
    assert.equal(await c.startSession(s, first), "started");
    let counts = await until(() => c.getSessionCounts(s), (v) => v?.grading === 10, "10 grading");
    assert.equal(counts?.waiting, 1990);
    for (let i = 0; i < 10; i++) assert.equal(await c.submitSheet(s, `x${i}`), "accepted");
    assert.equal(await c.submitSheet(s, "overflow"), "session-full-send-again-later");
    counts = await c.getSessionCounts(s);
    assert.equal(counts?.waiting, 2000);
    try {
      scoring.open();
      // Draining 2010 gradings takes minutes on a dev server; check progress and invariants, then stop.
      counts = await until(() => c.getSessionCounts(s), (v) => (v?.graded ?? 0) >= 50, "progress");
      assert.equal(counts!.graded + counts!.grading + counts!.waiting + counts!.failed, counts!.accepted);
      assert.ok(counts!.grading <= 10);
      assert.ok(scoring.peak <= 10, `peak ${scoring.peak}`);
    } finally {
      scoring.open();
      await app.client.stopFlow(`session-${s}`);
    }
  });
});

test("concurrent stations racing the session end never lose an accepted sheet", async () => {
  await withApp(new GatedScoring(false), async (c) => {
    const s = randomUUID();
    await c.startSession(s, ["first"]);
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => c.submitSheet(s, `r${i}`)));
    const accepted = results.filter((r) => r === "accepted").length;
    for (const r of results) assert.ok(["accepted", "session-ended", "busy-send-again-later"].includes(r), r);
    const counts = await until(() => c.getSessionCounts(s), (v) => v?.open === false, "ends");
    console.log("race", accepted, JSON.stringify(results.filter((r) => r !== "accepted")), JSON.stringify(counts));
    assert.equal(counts?.graded, 1 + accepted);
  });
});

test("a sheet sent while the session goes idle is graded or refused, never lost", async () => {
  await withApp(new GatedScoring(false), async (c) => {
    for (let round = 0; round < 3; round++) {
      const s = randomUUID();
      await c.startSession(s, ["first"]);
      let accepted = 0;
      for (let i = 0; i < 80; i++) {
        const result = await c.submitSheet(s, `n${i}`);
        if (result === "accepted") accepted++;
        else assert.equal(result, "session-ended");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      const counts = await until(() => c.getSessionCounts(s), (v) => v?.open === false, "ends");
      console.log("idle-race", accepted, JSON.stringify(counts));
      assert.equal(counts?.graded, 1 + accepted);
    }
  });
});
