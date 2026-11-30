// Exercises every user action against a running Dex server (dexcli dev).
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { startAuctionApplication } from "./controller.js";
import { INACTIVITY_TIMER_ID } from "./auction-lot-flow.js";

const app = await startAuctionApplication({
  serverAddress: process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  blobCacheDirectory: await mkdtemp(join(tmpdir(), "auction-cache-")),
});
const run = `${process.argv[2] ?? "demo"}-${process.pid}`;
async function until<T>(fn: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v !== undefined) return v; await new Promise((r) => setTimeout(r, 200)); }
  throw new Error("timed out");
}
try {
  // 1. validation, concurrency, ordering
  const lot = `lot-a-${run}`;
  await app.openLot(lot);
  assert.equal((await app.placeBid(lot, "", 5)).accepted, false);
  assert.equal((await app.placeBid(lot, "ann", 0)).accepted, false);
  assert.equal((await app.placeBid(lot, "ann", -3)).accepted, false);
  const receipts = await Promise.all(Array.from({ length: 130 }, (_, i) => app.placeBid(lot, `b${i}`, i + 1)));
  assert.ok(receipts.every((r) => r.accepted), "no valid bid refused under concurrency");
  const first = await until(async () => { const p = await app.getLot(lot); return p && p.totalBidsAccepted === 130 ? p : undefined; });
  assert.equal(first.bids.length, 50);
  assert.equal(first.status.state, "open");
  const p2 = await app.getLot(lot, first.olderPageToken);
  const p3 = await app.getLot(lot, p2!.olderPageToken);
  assert.equal(p3!.bids.length, 30);
  assert.equal(p3!.olderPageToken, undefined);
  const all = [...first.bids, ...p2!.bids, ...p3!.bids];
  assert.deepEqual(all.map((b) => b.sequence), Array.from({ length: 130 }, (_, i) => 129 - i));

  // 2. seller ends: earlier bids count, later bids refused
  assert.equal((await app.placeBid(lot, "late", 999)).accepted, true);
  assert.equal((await app.endAuction(lot, "sold to the room")).accepted, true);
  const ended = await until(async () => { const p = await app.getLot(lot); return p?.status.state === "ended" ? p : undefined; });
  assert.equal(ended.totalBidsAccepted, 131);
  assert.deepEqual(ended.status, { state: "ended", closingNote: "sold to the room" });
  assert.equal((await app.placeBid(lot, "tooLate", 1)).accepted, false);

  // 3. unsold after 30 days of silence (timer skipped, not shortened)
  const quiet = `lot-b-${run}`;
  await app.openLot(quiet);
  await new Promise((r) => setTimeout(r, 1000));
  await app.client.skipTimer(quiet, StepExecutionId.of("AwaitBidOrClosure"), TimerId.byConditionId(INACTIVITY_TIMER_ID));
  const unsold = await until(async () => { const p = await app.getLot(quiet); return p?.status.state === "unsold" ? p : undefined; });
  assert.equal(unsold.bids.length, 0);

  // 4. retention: 2,100 bids keeps the newest >= 2,000
  const big = `lot-c-${run}`;
  await app.openLot(big);
  for (let batch = 0; batch < 21; batch++) {
    await Promise.all(Array.from({ length: 100 }, (_, i) => app.placeBid(big, "x", batch * 100 + i + 1)));
  }
  await until(async () => { const p = await app.getLot(big); return p && p.totalBidsAccepted === 2100 ? p : undefined; });
  let page = await app.getLot(big); let kept = 0; let newestAmt = page!.bids[0].sequence;
  while (page) { kept += page.bids.length; if (page.olderPageToken === undefined) break; page = await app.getLot(big, page.olderPageToken); }
  assert.ok(kept >= 2000 && kept <= 2050, `kept ${kept}`);
  assert.equal(newestAmt, 2099);
  console.log("ALL OK; retained", kept);
} finally {
  await app.stop();
}
