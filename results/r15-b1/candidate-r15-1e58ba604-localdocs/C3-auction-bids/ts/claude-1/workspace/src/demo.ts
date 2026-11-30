import assert from "node:assert/strict";
import { AuctionController } from "./controller.js";

const c = await AuctionController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801");
const id = `lot-${Date.now()}`;
try {
  await c.openLot(id); await c.openLot(id);
  assert.equal((await c.placeBid(id, { bidder: "", amount: 5 })).accepted, false);
  assert.equal((await c.placeBid(id, { bidder: "a", amount: 0 })).accepted, false);
  const rs = await Promise.all(Array.from({ length: 230 }, (_, i) => c.placeBid(id, { bidder: `b${i}`, amount: i + 1 })));
  assert.ok(rs.every((r) => r.accepted));
  await waitFor(async () => (await c.getLot(id))?.totalBidsAccepted === 230);
  const p0 = await c.listBids(id);
  assert.equal(p0.bids.length, 50);
  assert.ok(p0.bids[0]!.seq === 229 && p0.bids[49]!.seq === 180);
  let page = p0, n = 0;
  while (true) { n += page.bids.length; if (page.nextBefore === undefined) break; page = await c.listBids(id, page.nextBefore); }
  assert.equal(n, 230);
  const end = await c.endAuction(id, "sold to b229");
  assert.ok(end.ended);
  assert.equal((await c.placeBid(id, { bidder: "late", amount: 1 })).accepted, false);
  assert.equal((await c.endAuction(id, "again")).ended, false);
  const r = await c.waitForEnd(id, 30_000);
  assert.equal(r.status, "completed");
  const v = await c.getLot(id);
  console.log("ended lot:", v);
  assert.equal(v?.status, "ended"); assert.equal(v?.totalBidsAccepted, 230);

  const id2 = `${id}-b`;
  await c.openLot(id2);
  await c.placeBid(id2, { bidder: "x", amount: 3 });
  await waitFor(async () => (await c.getLot(id2))?.totalBidsAccepted === 1);
  await c.expireNow(id2);
  await c.waitForEnd(id2, 30_000);
  console.log("expired lot:", await c.getLot(id2));
  assert.equal((await c.getLot(id2))?.status, "unsold");
  console.log("OK");
} finally { await c.stop(); }

async function waitFor(f: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("timeout");
}
