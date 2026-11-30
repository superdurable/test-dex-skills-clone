import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { startAuctionApp } from "../src/app.js";
import { AuctionController } from "../src/controller.js";
import { StepExecutionId, TimerId } from "@superdurable/dex";
import { RETAINED_BID_COUNT } from "../src/lot-flow.js";
const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
let app;
let auction;
let dir;
before(async () => {
    dir = await mkdtemp(join(tmpdir(), "auction-test-"));
    app = await startAuctionApp(serverAddress, dir);
    auction = new AuctionController(app.client, app.lotFlow);
});
after(async () => {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
});
async function until(read, done, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const v = await read();
        if (done(v))
            return v;
        assert.ok(Date.now() < deadline, "timed out");
        await new Promise((r) => setTimeout(r, 100));
    }
}
test("invalid bids are refused with a reason; valid ones are recorded", async () => {
    const lot = `t-${randomUUID()}`;
    assert.equal(await auction.openLot(lot), "opened");
    assert.equal(await auction.openLot(lot), "opened"); // same request: attaches
    const noBidder = await auction.placeBid(lot, "  ", 5);
    assert.equal(noBidder.accepted, false);
    assert.equal((await auction.placeBid(lot, "a", 0)).accepted, false);
    assert.equal((await auction.placeBid(lot, "a", "ten")).accepted, false);
    assert.deepEqual(await auction.placeBid(lot, "ann", 10), { accepted: true });
    assert.deepEqual(await auction.placeBid(lot, "bo", 12.5), { accepted: true });
    const status = await until(() => auction.getLotStatus(lot), (s) => s?.bidsRecorded === 2);
    assert.equal(status?.status, "open");
    const page = await auction.listBids(lot);
    assert.deepEqual(page?.bids.map((b) => b.bidder), ["bo", "ann"]);
});
test("simultaneous bids are all accepted and recorded; close keeps them", async () => {
    const lot = `t-${randomUUID()}`;
    await auction.openLot(lot);
    const results = await Promise.all(Array.from({ length: 120 }, (_, i) => auction.placeBid(lot, `b${i}`, i + 1)));
    assert.ok(results.every((r) => r.accepted));
    assert.deepEqual(await auction.endAuction(lot, "sold!"), { accepted: true });
    const status = await until(() => auction.getLotStatus(lot), (s) => s?.status === "ended");
    assert.equal(status?.endedHow, "closed-by-seller");
    assert.equal(status?.closingNote, "sold!");
    assert.equal(status?.bidsRecorded, 120);
    // Newest first, 50 per page, paging back.
    const p1 = await auction.listBids(lot);
    assert.equal(p1?.bids.length, 50);
    assert.equal(p1?.bids[0]?.sequence, 120);
    const p2 = await auction.listBids(lot, p1?.nextBefore);
    assert.equal(p2?.bids[0]?.sequence, 70);
    const p3 = await auction.listBids(lot, p2?.nextBefore);
    assert.equal(p3?.bids.length, 20);
    assert.equal(p3?.nextBefore, undefined);
    // After the end, bids and a second close are refused.
    assert.equal((await auction.placeBid(lot, "late", 1)).accepted, false);
    assert.equal((await auction.endAuction(lot, "again")).accepted, false);
    assert.equal((await auction.endAuction(lot, " ")).accepted, false);
});
test("only the most recent bids are kept", async () => {
    const lot = `t-${randomUUID()}`;
    await auction.openLot(lot);
    const total = RETAINED_BID_COUNT + 150;
    for (let start = 0; start < total; start += 250) {
        await Promise.all(Array.from({ length: Math.min(250, total - start) }, (_, i) => auction.placeBid(lot, "x", start + i + 1)));
    }
    await until(() => auction.getLotStatus(lot), (s) => s?.bidsRecorded === total, 60_000);
    let count = 0;
    let oldest = Infinity;
    let before;
    for (;;) {
        const page = await auction.listBids(lot, before);
        assert.ok(page);
        count += page.bids.length;
        oldest = Math.min(oldest, ...page.bids.map((b) => b.sequence));
        if (page.nextBefore === undefined)
            break;
        before = page.nextBefore;
    }
    assert.equal(count, RETAINED_BID_COUNT);
    assert.equal(oldest, total - RETAINED_BID_COUNT + 1);
});
test("unknown lot", async () => {
    assert.equal(await auction.getLotStatus("nope-" + randomUUID()), undefined);
    assert.equal((await auction.placeBid("nope-" + randomUUID(), "a", 1)).accepted, false);
});
test("a lot nobody bids on ends unsold when the 30 days run out", async () => {
    const lot = `t-${randomUUID()}`;
    await auction.openLot(lot);
    await skipInactivityTimer(lot, 1);
    const status = await until(() => auction.getLotStatus(lot), (s) => s?.status === "ended");
    assert.equal(status?.endedHow, "unsold");
    assert.equal((await auction.placeBid(lot, "late", 5)).accepted, false);
});
test("a bid restarts the 30 days: the first timer is gone", async () => {
    const lot = `t-${randomUUID()}`;
    await auction.openLot(lot);
    await auction.placeBid(lot, "ann", 5);
    await until(() => auction.getLotStatus(lot), (s) => s?.bidsRecorded === 1);
    // The first wait ended with the bid; the new wait (execution 2) holds a fresh timer.
    await skipInactivityTimer(lot, 2);
    const status = await until(() => auction.getLotStatus(lot), (s) => s?.status === "ended");
    assert.equal(status?.endedHow, "unsold");
    assert.equal(status?.bidsRecorded, 1);
});
/** The Step may not be waiting yet; retry until its Timer is pending. */
async function skipInactivityTimer(lot, execution) {
    const deadline = Date.now() + 10_000;
    for (;;) {
        try {
            await app.client.skipTimer(`lot-${lot}`, StepExecutionId.of("AwaitBids", execution), TimerId.byConditionId("no-bids-for-30-days"));
            return;
        }
        catch (error) {
            if (Date.now() > deadline)
                throw error;
            await new Promise((r) => setTimeout(r, 100));
        }
    }
}
