import assert from "node:assert/strict";
import { AuctionController } from "./controller.js";

const c = await AuctionController.start();
try {
  const lot = `lot-${Date.now()}`;
  await c.openLot(lot, "Vase");
  await c.openLot(lot, "Vase");
  assert.equal((await c.placeBid(lot, "", 5)).accepted, false);
  assert.equal((await c.placeBid(lot, "a", 0)).accepted, false);
  assert.equal((await c.placeBid(lot, "a", -3)).accepted, false);
  const N = 2300;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => c.placeBid(lot, `b${i}`, i + 1)));
  assert.ok(results.every((r) => r.accepted), "all valid concurrent bids accepted");
  const deadline = Date.now() + 60_000;
  while ((await c.getLot(lot)).totalBids < N && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const v = await c.getLot(lot);
  assert.equal(v.totalBids, N);
  let page = await c.getBids(lot);
  assert.equal(page.bids.length, 50);
  assert.equal(page.bids[0].seq, N - 1);
  let count = 0, last = Infinity;
  for (;;) {
    for (const b of page.bids) { assert.ok(b.seq < last); last = b.seq; count++; }
    if (page.olderCursor === undefined) break;
    page = await c.getBids(lot, page.olderCursor);
  }
  console.log("readable bids:", count, "oldest seq", last);
  assert.ok(count >= 2000 && count <= 2050);
  assert.deepEqual(await c.endAuction(lot, "sold!"), { ended: true });
  await new Promise((r) => setTimeout(r, 1500));
  const e = await c.getLot(lot);
  assert.equal(e.status, "ended");
  assert.equal(e.closingNote, "sold!");
  assert.equal((await c.placeBid(lot, "late", 1)).accepted, false);
  console.log("OK", e);
} finally {
  await c.stop();
}
