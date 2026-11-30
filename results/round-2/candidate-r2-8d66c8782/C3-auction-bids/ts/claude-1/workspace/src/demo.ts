import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionController } from "./controller.js";

const run = String(process.pid);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await sleep(100);
  }
}

const c = await AuctionController.start("127.0.0.1:8801", mkdtempSync(join(tmpdir(), "auction-cache-")));
try {
  // 1. validation
  const lot = `A-${run}`;
  await c.openLot(lot);
  await c.openLot(lot); // idempotent
  await until(async () => (await c.getLot(lot)) as any);
  for (const [b, a] of [["", 5], ["  ", 5], ["x", 0], ["x", -3], ["x", NaN]] as const) {
    const r = await c.placeBid(lot, b, a);
    assert.equal(r.accepted, false);
  }
  console.log("invalid bids refused:", await c.placeBid(lot, "", 5));

  // 2. 2,600 concurrent bids: none refused, all recorded, only newest 2,000 kept
  const N = 2600;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => c.placeBid(lot, `b${i % 7}`, i + 1)));
  assert.ok(results.every((r) => r.accepted), "no valid bid may be refused");
  await until(async () => (await c.getLot(lot))?.totalBidsAccepted === N);
  const first = await c.getBids(lot);
  assert.equal(first.bids.length, 50);
  assert.deepEqual(first.bids.map((b) => b.sequence), Array.from({ length: 50 }, (_, i) => N - 1 - i));
  let pages = 1, total = first.bids.length, token = first.olderPageToken, last = first.bids.at(-1)!.sequence;
  while (token !== undefined) {
    const p = await c.getBids(lot, token);
    assert.equal(p.bids[0].sequence, last - 1); // contiguous
    last = p.bids.at(-1)!.sequence; total += p.bids.length; pages++; token = p.olderPageToken;
  }
  assert.equal(total, 2000); assert.equal(last, N - 2000); assert.equal(pages, 40);
  console.log(`paged ${pages} pages, ${total} retained bids, oldest sequence ${last}`);

  // 3. seller ends with a note; bids after are refused; recorded bids still count
  console.log("end:", await c.endAuction(lot, "Sold outside the platform"));
  console.log("late bid:", await c.placeBid(lot, "late", 1));
  const ended = await until(async () => { const l = await c.getLot(lot); return l?.status === "ended" ? l : undefined; });
  assert.equal(ended.endedHow, "ended-by-seller");
  assert.equal(ended.closingNote, "Sold outside the platform");
  assert.equal(ended.totalBidsAccepted, N);
  assert.equal((await c.getBids(lot)).bids.length, 50); // still readable after close
  console.log("ended lot:", ended);

  // 4. unsold after 30 days without bids (Timer skipped through the Client), and a bid restarts the window
  const lot2 = `B-${run}`;
  await c.openLot(lot2);
  await until(async () => (await c.getLot(lot2)) as any);
  assert.equal((await c.placeBid(lot2, "ann", 10)).accepted, true);
  await until(async () => (await c.getLot(lot2))?.totalBidsAccepted === 1);
  // the bid restarted the wait: it is now AwaitBids execution #2
  await until(async () => { try { await c.skipNoBidWindow(lot2, 2); return true; } catch { return false; } });
  const unsold = await until(async () => { const l = await c.getLot(lot2); return l?.status === "ended" ? l : undefined; });
  assert.equal(unsold.endedHow, "unsold-no-bids-for-30-days");
  console.log("unsold lot:", unsold);
  console.log("OK");
} finally {
  await c.stop();
}
