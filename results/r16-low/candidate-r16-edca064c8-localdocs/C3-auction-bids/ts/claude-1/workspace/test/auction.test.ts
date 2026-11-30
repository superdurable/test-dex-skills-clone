import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AuctionController } from "../src/controller.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:38801";
let dir: string;
let app: AuctionController;
const run = `t${process.pid}`;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "auction-test-"));
  app = await AuctionController.start({ serverAddress, blobCacheDirectory: dir, inactivityMs: 4000 });
});
after(async () => {
  await app.stop();
  await rm(dir, { recursive: true, force: true });
});

async function until<T>(fn: () => Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("invalid bids refused with reason; concurrent valid bids all recorded; end keeps them", async () => {
  const id = `${run}-a`;
  await app.openLot(id, "Vase");
  await app.openLot(id, "Vase");
  assert.equal((await app.placeBid(id, "", 5)).accepted, false);
  assert.equal((await app.placeBid(id, "x", 0)).accepted, false);
  assert.equal((await app.placeBid(id, "x", -1)).accepted, false);
  assert.match((await app.placeBid(id, undefined, 3)).reason!, /bidder/);
  const receipts = await Promise.all(Array.from({ length: 120 }, (_, i) => app.placeBid(id, `b${i}`, i + 1)));
  assert.ok(receipts.every((r) => r.accepted));
  const end = await app.endAuction(id, "sold to the room");
  assert.equal(end.accepted, true);
  const lot = await until(async () => {
    const l = await app.getLot(id);
    return l?.state === "ended" ? l : undefined;
  });
  assert.equal(lot.endedHow, "ended_by_seller");
  assert.equal(lot.closingNote, "sold to the room");
  assert.equal(lot.totalBidsAccepted, 120);
  const p1 = await app.getBids(id);
  assert.equal(p1.bids.length, 50);
  const p2 = await app.getBids(id, p1.nextBefore);
  const p3 = await app.getBids(id, p2.nextBefore);
  assert.equal(p3.bids.length, 20);
  assert.equal(p3.nextBefore, undefined);
  const all = [...p1.bids, ...p2.bids, ...p3.bids];
  assert.deepEqual(all.map((b) => b.seq), Array.from({ length: 120 }, (_, i) => 119 - i));
  assert.equal(new Set(all.map((b) => b.bidder)).size, 120);
  const late = await app.placeBid(id, "late", 1000);
  assert.equal(late.accepted, false);
  assert.match(late.reason!, /not open/);
});

test("30 days without bids ends unsold (shortened here); a bid restarts the timer", async () => {
  const id = `${run}-b`;
  await app.openLot(id, "Lamp");
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await app.placeBid(id, "a", 1)).accepted, true);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal((await app.getLot(id))?.state, "open");
  const lot = await until(async () => {
    const l = await app.getLot(id);
    return l?.state === "ended" ? l : undefined;
  }, 30000);
  assert.equal(lot.endedHow, "unsold");
  assert.equal(lot.totalBidsAccepted, 1);
});

test("only the newest 2000+ bids kept; reading newest first works", { timeout: 300000 }, async () => {
  const id = `${run}-c`;
  await app.openLot(id, "Big");
  const N = 2300;
  for (let s = 0; s < N; s += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, i) => app.placeBid(id, "p", s + i + 1)));
  }
  await until(async () => (await app.getLot(id))?.totalBidsAccepted === N);
  let before: number | undefined;
  let count = 0;
  let newest = -1;
  for (;;) {
    const page = await app.getBids(id, before);
    if (newest < 0) newest = page.bids[0]!.seq;
    count += page.bids.length;
    if (page.nextBefore === undefined) break;
    before = page.nextBefore;
  }
  assert.equal(newest, N - 1);
  assert.ok(count >= 2000 && count <= 2050, `kept ${count}`);
});
