import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuctionController } from "./auction-controller.js";

const address = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const app = await AuctionController.start(address, await mkdtemp(join(tmpdir(), "auction-")));
const lot = `lot-${process.pid}`;
try {
  await app.openLot(lot);
  await app.openLot(lot);
  const bad1 = await app.placeBid(lot, "", 5);
  const bad2 = await app.placeBid(lot, "ann", 0);
  assert.equal(bad1.accepted, false); assert.equal(bad2.accepted, false);
  console.log("refusals:", bad1.reason, "|", bad2.reason);

  const N = 2600;
  const results = await Promise.all(Array.from({ length: N }, (_, i) => app.placeBid(lot, `b${i % 7}`, i + 1)));
  assert.ok(results.every((r) => r.accepted), "all concurrent valid bids accepted");
  await new Promise((r) => setTimeout(r, 4000));
  let state = await app.getLotState(lot);
  console.log("state", state);
  const page1 = await app.getBidsPage(lot);
  console.log("page1", page1.bids.length, page1.bids[0], page1.olderCursor);
  let cursor = page1.olderCursor, pages = 1, total = page1.bids.length;
  const seen = new Set(page1.bids.map((b) => b.sequence));
  while (cursor !== undefined) { const p = await app.getBidsPage(lot, cursor); pages++; total += p.bids.length; p.bids.forEach((b) => seen.add(b.sequence)); cursor = p.olderCursor; }
  console.log({ pages, total, distinct: seen.size });
  assert.ok(total >= 2000 && total <= 2500);

  console.log(await app.endAuction(lot, "Sold out of band"));
  await new Promise((r) => setTimeout(r, 2000));
  state = await app.getLotState(lot);
  console.log("state", state);
  assert.equal(state.status, "ended"); assert.equal(state.totalBidsAccepted, N);
  console.log("late bid:", await app.placeBid(lot, "zed", 9), "second end:", await app.endAuction(lot, "x"));
  console.log("OK");
} finally { await app.stop(); }
