import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createController } from './controller.js';

test('concurrent bids persist in order and closure preserves pages', async () => {
  const app = await createController(process.env.DEX_ADDRESS ?? '127.0.0.1:18801', `/tmp/auction-cache-${randomUUID()}`);
  const id = `auction-${randomUUID()}`;
  try {
    await app.start(id);
    assert.equal((await app.bid(id, 'invalid', { bidder: '', amount: 2 })).accepted, false);
    const results = await Promise.all(Array.from({ length: 100 }, (_, n) => app.bid(id, `bid-${n}`, { bidder: `bidder-${n}`, amount: n + 1 })));
    assert.equal(results.filter(r => r.accepted).length, 100);
    const first = await app.read(id); assert.equal(first.bids.length, 50); assert.equal(first.bids[0].sequence, 100);
    const second = await app.read(id, first.nextBefore); assert.equal(second.bids.length, 50); assert.equal(second.bids[49].sequence, 1);
    assert.equal((await app.end(id, 'close', 'Finished')).ended, true);
    assert.equal((await app.bid(id, 'late', { bidder: 'late', amount: 1 })).accepted, false);
    const closed = await app.read(id); assert.equal(closed.status, 'ended'); assert.deepEqual(closed.end, { reason: 'seller', note: 'Finished' });
  } finally { await app.close(); }
});
