import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AuctionController } from "./auction-controller.js";
import type { BidPage } from "./auction-lot-flow.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8805";
let controller: AuctionController;
let cacheDirectory: string;

before(async () => {
  cacheDirectory = await mkdtemp(join(tmpdir(), "auction-test-"));
  controller = await AuctionController.start(serverAddress, cacheDirectory);
});
after(async () => {
  await controller.stop();
  await rm(cacheDirectory, { recursive: true, force: true });
});

/** Polls the read model with a bound until the lot has recorded `count` bids. */
async function untilRecorded(lotId: string, count: number): Promise<BidPage> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const view = await controller.getLot(lotId);
    if (view.status !== "not-found" && (view as BidPage).totalBidsAccepted >= count) {
      return view as BidPage;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`lot ${lotId} did not record ${count} bids in time`);
}

test("invalid bids are refused with a reason; valid concurrent bids are all kept in order", async () => {
  const lotId = `lot-${randomUUID()}`;
  assert.equal(await controller.openLot(lotId), "opened");
  assert.equal(await controller.openLot(lotId), "opened"); // same request: attaches
  for (const [bidder, amount] of [["", 5], ["  ", 5], ["ann", 0], ["ann", -1], ["ann", Number.NaN]] as const) {
    const result = await controller.placeBid(lotId, bidder, amount);
    assert.equal(result.accepted, false);
    assert.ok(!result.accepted && result.reason.length > 0);
  }
  const results = await Promise.all(Array.from({ length: 120 }, (_, i) => controller.placeBid(lotId, `b${i}`, i + 1)));
  assert.ok(results.every((result) => result.accepted), JSON.stringify(results.find((r) => !r.accepted)));
  const view = await untilRecorded(lotId, 120);
  assert.equal(view.status, "open");
  assert.equal(view.bids.length, 50);
  assert.equal(view.bids[0]!.sequence, 119);
  const second = (await controller.getLot(lotId, view.nextPageToken)) as BidPage;
  assert.equal(second.bids[0]!.sequence, 69);
  const third = (await controller.getLot(lotId, second.nextPageToken)) as BidPage;
  assert.equal(third.bids.length, 20);
  assert.equal(third.nextPageToken, undefined);
});

test("sequential bids keep acceptance order; seller close ends the lot and refuses later bids", async () => {
  const lotId = `lot-${randomUUID()}`;
  await controller.openLot(lotId);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await controller.placeBid(lotId, "ann", 10 + i), { accepted: true });
  }
  assert.deepEqual(await controller.closeLot(lotId, "sold offline"), { accepted: true });
  await controller.waitUntilEnded(lotId, 30_000);
  const view = (await controller.getLot(lotId)) as BidPage;
  assert.equal(view.status, "ended");
  assert.deepEqual(view.ending, { kind: "closed-by-seller", note: "sold offline" });
  assert.deepEqual(view.bids.map((b) => b.amount), [14, 13, 12, 11, 10]);
  const late = await controller.placeBid(lotId, "bob", 99);
  assert.equal(late.accepted, false);
});

test("30 days without bids ends the lot as unsold", async () => {
  const lotId = `lot-${randomUUID()}`;
  await controller.openLot(lotId);
  await controller.placeBid(lotId, "ann", 1);
  await untilRecorded(lotId, 1);
  await controller.expireInactivityTimerNow(lotId);
  await controller.waitUntilEnded(lotId, 30_000);
  const view = (await controller.getLot(lotId)) as BidPage;
  assert.equal(view.status, "ended");
  assert.equal(view.ending?.kind, "unsold");
});

test("only the newest 2,000 bids are retained", { timeout: 300_000 }, async () => {
  const lotId = `lot-${randomUUID()}`;
  await controller.openLot(lotId);
  const total = 2_230;
  for (let start = 0; start < total; start += 100) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(100, total - start) }, (_, i) => controller.placeBid(lotId, "z", start + i + 1)),
    );
    assert.ok(batch.every((r) => r.accepted));
  }
  let view = await untilRecorded(lotId, total);
  assert.equal(view.totalBidsAccepted, total);
  let retained = 0;
  while (true) {
    retained += view.bids.length;
    if (view.nextPageToken === undefined) break;
    view = (await controller.getLot(lotId, view.nextPageToken)) as BidPage;
  }
  assert.ok(retained >= 2_000 && retained <= 2_050, `retained ${retained}`);
});

test("unknown lot reads as not-found and bids on it are refused", async () => {
  assert.deepEqual(await controller.getLot(`missing-${randomUUID()}`), { status: "not-found" });
  assert.equal((await controller.placeBid(`missing-${randomUUID()}`, "a", 1)).accepted, false);
});
