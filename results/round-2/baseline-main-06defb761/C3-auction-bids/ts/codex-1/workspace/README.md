# Auction process

One `AuctionFlow` owns one lot. `placeBid` validates and commits the bid, assigns its sequence, and moves the inactivity deadline in one locked RPC. `endAuction` and the timer execution use the same lock; their commit order decides a race. A timer that wakes for an old deadline checks the latest deadline under the lock and waits again if needed. The controller retries lock conflicts instead of refusing concurrent valid bids. No external service is needed.

The state keeps the latest 2,000 accepted bids, ordered by a monotonically increasing sequence. `read(id, before?)` returns up to 50 newest first and a `nextBefore` cursor. A cursor is exclusive and remains stable as new bids arrive; entries that have since fallen out of the 2,000-bid window are unavailable. Amounts are positive finite JavaScript numbers in US dollars; this example does not calculate payments or impose a currency precision rule.

## Run

Use Node 22 or 24 and a compatible Dex server. Install with `npm ci`, then `npm run build`. For a local server, run `dexcli dev -open=false -connectors-mcp=false`; it listens on `127.0.0.1:8801` by default. The controller is a TypeScript API, for example:

```ts
import { createController } from './dist/controller.js';
const auction = await createController();
try {
  await auction.start('lot-123');
  await auction.bid('lot-123', 'bid-request-1', { bidder: 'Alice', amount: 25 });
  const first = await auction.read('lot-123');
  const older = first.nextBefore === undefined ? undefined : await auction.read('lot-123', first.nextBefore);
  await auction.end('lot-123', 'close-request-1', 'Bidding has closed');
} finally { await auction.close(); }
```

Every logical bid or close needs a unique request ID, reused only for retries of that same request. A successful bid response means its state committed. A transport error can leave the outcome unknown: retry with the same request ID while Dex retains its deduplication record, rather than treating the error as a refusal. Dex failures other than lock contention propagate to the caller. The lock retry intentionally has no contention cutoff, so an unavailable or indefinitely stalled worker requires operational intervention.

The start is idempotent for the same lot ID and never deliberately reuses a retained ID. The inactive timer starts at Flow creation. It uses the worker clock to calculate and check the deadline; workers need synchronized clocks. The timer's execution can be delayed by outages or worker availability, although bids arriving after the deadline are rejected even if the timer has not executed yet. A seller-ended run remains active until its pending timer wakes; the durable business state reports it ended immediately.

Dex stores the current state durably and its history window bounds historical events. Configure durable server storage, backups, and closed-run retention to preserve the latest 2,000 bids and outcome for as long as required: purging a run deletes its Attributes. This example does not provide a separate archive. The bounded single Attribute is simple but rewrites up to 2,000 bid records per bid; load testing and, if needed, bounded chunking are appropriate before high-volume deployment.

For the integration test, start `dexcli dev -open=false -connectors-mcp=false -dex-port=18801 -web-port=18802`, then run `npm test` (or set `DEX_ADDRESS`). It checks concurrent acceptance, order, pagination, validation, and seller closure against a real local Dex server. It does not wait 30 days or simulate a server crash.
