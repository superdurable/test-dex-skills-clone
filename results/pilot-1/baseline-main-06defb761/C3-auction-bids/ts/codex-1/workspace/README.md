# Dex auction

A TypeScript Dex Flow and an in-process controller. Each auction ID owns one Flow. `startAuction`, `placeBid`, `endAuction`, and `readAuction` are the public operations; `close` shuts down the Worker, Client, and cache. No external services or UI are needed. Dollar amounts are finite positive JavaScript numbers; the model does not impose bid increments, a highest-bid rule, or currency rounding.

Use Node 22 or 24 and a compatible Dex Server. Install with `npm ci`, run a local server with `dexcli dev`, and point the controller at its gRPC address:

```ts
import { createAuctionController } from './dist/src/controller.js';

const auction = await createAuctionController('127.0.0.1:8801', './.cache');
try {
  const openedAt = Date.now(); // save this along with the start request ID for retries
  await auction.startAuction('lot-1', 'start-lot-1', openedAt);
  await auction.placeBid('lot-1', 'bid-unique-1', { bidder: 'Ada', amount: 125 });
  const page = await auction.readAuction('lot-1');
  if (page.nextBefore !== null) await auction.readAuction('lot-1', page.nextBefore);
  await auction.endAuction('lot-1', 'seller-close-unique-1', 'Thank you');
} finally {
  await auction.close();
}
```

`npm run build` type-checks and builds. With a local Dex Server running, `DEX_SERVER_ADDRESS=127.0.0.1:8801 npm test` runs the integration test. Without that variable the integration test is skipped.

## Behavior and operation

The start initializes state atomically. The caller supplies the opening time, a stable auction ID, and a unique start request ID; retry the same start with exactly the same arguments. The auction ID cannot be reused. Supply a unique request ID per bid or seller close and reuse it only for retries of that exact action. Keep request IDs and inputs available to reconcile a transport failure: a timeout or unavailable server can leave the outcome unknown. Lock conflicts are retried with jitter until they resolve; they are not refused bids. Other infrastructure errors are surfaced, not treated as business refusals. Dex request-ID deduplication is subject to server retention; a retry after the deduplication window or Flow closure cannot always recover the original response.

A single transactional RPC lock serializes the accepted bid, the rolling list, the inactivity deadline, and seller closure. The resulting sequence records acceptance order. An accepted bid and the replacement timer are committed together; a synchronous response is returned only after the RPC commits. The controller validates malformed bids before contacting Dex and the Flow validates them again. The stored array retains only the newest 2,000 bids. Each read takes one committed snapshot and pages backwards using an exclusive sequence cursor, 50 at a time. Bids evicted between page reads are no longer available.

The durable timer ends the lot as unsold after 30 days without an accepted bid, including when earlier bids exist, as requested. Every bid sets a fresh deadline and atomically replaces the previous timer. The deadline is checked under the same lock as acceptance, so a delayed timer cannot permit a late bid. Reads also reflect an expired deadline while the timer awaits a Worker. Time calculations use Worker clocks and the caller-supplied opening time, so those clocks must be synchronized. Timer dispatch can be delayed by server or Worker downtime; the deadline still governs acceptance. Seller closure stores its note before completing the Flow.

Dex retains only an approximate window of 4,000 history events for this high-volume run; business reads use current Attributes, not history. Configure the server's closed-Flow retention to cover the period for which ended auctions must remain readable, and use durable server storage. Pruning old bids from the current list does not immediately erase historical event data. The example stores one bounded array and rewrites it per bid; for sustained extreme throughput, measure contention and storage cost. Concurrent calls may wait through repeated lock conflicts, and availability or resource exhaustion cannot be ruled out.
