import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionController } from "./controller.js";

const c = await AuctionController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801",
  await mkdtemp(join(tmpdir(), "auction-cache-")));
try {
  const lot = `lot-${process.pid}`;
  await c.openLot(lot);
  assert.equal((await c.placeBid(lot, { bidder: "", amountUsd: 5 })).accepted, false);
  assert.equal((await c.placeBid(lot, { bidder: "a", amountUsd: 0 })).accepted, false);
  const rs = await Promise.all(Array.from({ length: 237 }, (_, i) => c.placeBid(lot, { bidder: `b${i}`, amountUsd: i + 1 })));
  assert.ok(rs.every((r) => r.accepted));
  let page = await c.getBids(lot);
  const deadline = Date.now() + 20000;
  while ((page = await c.getBids(lot)).bids.length === 0 || page.bids[0].seq < 237) { if (Date.now() > deadline) throw new Error("slow"); await new Promise((r) => setTimeout(r, 200)); }
  page = await c.getBids(lot);
  assert.equal(page.bids.length, 50); assert.equal(page.bids[0].seq, 237);
  let seen = page.bids.length, cur = page.nextCursor;
  while (cur !== undefined) { const p = await c.getBids(lot, cur); seen += p.bids.length; cur = p.nextCursor; }
  assert.equal(seen, 237);
  console.log(await c.endAuction(lot, "sold offline"), "total seen", seen);
  await new Promise((r) => setTimeout(r, 1500));
  console.log(await c.getStatus(lot), await c.placeBid(lot, { bidder: "late", amountUsd: 1 }));
  assert.equal((await c.getBids(lot)).bids.length, 50);
  console.log("OK");
} finally { await c.stop(); }
