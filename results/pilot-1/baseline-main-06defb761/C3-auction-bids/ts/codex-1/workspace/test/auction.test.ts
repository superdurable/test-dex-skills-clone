import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAuctionController } from '../src/controller.js';
import { INACTIVITY_MS } from '../src/auction.js';

const address = process.env.DEX_SERVER_ADDRESS;
test('auction actions, concurrent acceptance, pagination and closure on Dex', { skip: !address, timeout: 120_000 }, async () => {
  const app = await createAuctionController(address!, `/tmp/dex-auction-test-${randomUUID()}`);
  const id = `auction-${randomUUID()}`;
  try {
    await app.startAuction(id, `start-${id}`, Date.now());
    assert.deepEqual(await app.placeBid(id, 'invalid', { bidder: '', amount: 1 }), { accepted: false, reason: 'A bidder is required' });
    assert.equal((await app.placeBid(id, 'bad-amount', { bidder: 'A', amount: 0 })).accepted, false);
    const results = await Promise.all(Array.from({ length: 55 }, (_, i) => app.placeBid(id, `bid-${i}`, { bidder: `bidder-${i}`, amount: i + 1 })));
    assert.ok(results.every(result => result.accepted));
    assert.equal(new Set(results.map(result => result.accepted && result.sequence)).size, 55);
    const first = await app.readAuction(id);
    assert.equal(first.bids.length, 50);
    assert.equal(first.bids[0].sequence, 55);
    assert.equal(first.nextBefore, 6);
    const second = await app.readAuction(id, first.nextBefore!);
    assert.deepEqual(second.bids.map(b => b.sequence), [5, 4, 3, 2, 1]);
    assert.deepEqual(await app.endAuction(id, 'end', 'Thank you'), { ended: true });
    const closed = await app.readAuction(id);
    assert.deepEqual(closed.ending, { kind: 'seller', note: 'Thank you' });
    assert.equal((await app.placeBid(id, 'late', { bidder: 'A', amount: 1 })).accepted, false);
    const expired = `auction-${randomUUID()}`;
    await app.startAuction(expired, `start-${expired}`, Date.now() - INACTIVITY_MS - 1000);
    // The deadline already passed, independently of when the timer Step is dispatched.
    assert.equal((await app.placeBid(expired, 'late', { bidder: 'A', amount: 1 })).accepted, false);
  } finally { await app.close(); }
});
