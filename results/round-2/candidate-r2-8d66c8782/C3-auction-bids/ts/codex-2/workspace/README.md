# Dex auction

One `AuctionFlow` owns one lot. `AuctionController` is a minimal TypeScript API, not an HTTP service or UI. The seller and bidder identity/authorization are assumed to be enforced by the caller. There are no external integrations or credentials. Amounts are positive finite US dollar numbers; no minimum increment or highest-bid calculation was requested.

## Run

Use Node 22 or 24 and `dexcli` compatible with SDK 1.45.16. Install with `npm ci`, then `npm run build` and `npm run visualize`. Start a local server with:

```sh
mkdir -p definitions
npm run visualize
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the printed server address. From another Node program, import `startApplication` from `dist/main.js`, call it with that address, and use the returned `controller`:

```js
const app = await startApplication('127.0.0.1:8801');
try {
  await app.controller.start('lot-123');
  await app.controller.bid('lot-123', { bidder: 'Ada', amount: 25 }, 'bid-request-123');
  await app.controller.close('lot-123', 'Sale ended', 'close-request-123');
  // Close is queued; wait for completion if a final result is required.
  await app.client.waitForFlow('lot-123', 30000);
  console.log(await app.controller.status('lot-123'));
  const page = await app.controller.bids('lot-123');
  if (page.nextBefore !== undefined) console.log(await app.controller.bids('lot-123', page.nextBefore));
} finally { await app.stop(); }
```

Use a distinct request ID for each logical action and reuse it only to retry that action. Dex's request-ID deduplication has a bounded server window; retrying after eviction can produce another bid. An RPC response can be unknown after a transport failure, so preserve the ID for retries and do not treat a transport error as a refusal.

## Model and operational boundaries

A start uses the lot ID as stable Flow ID, an ID-derived start request ID, and disallows reuse. The initialization Step establishes open state. A validation RPC rejects missing bidders and nonpositive/nonfinite amounts immediately; valid bids are committed to a durable FIFO Channel without a shared bid-state lock. A single Step consumes bounded batches and assigns increasing sequence numbers. A seller closure and a 30-day inactivity Timer race that queue; bid conditions have priority. Completion checks the queue atomically and drains any bid accepted during closure before finishing. Bids may still be accepted while a close request is being processed; all such accepted bids are included. Reads of recorded bids are asynchronous with queue processing, so an accepted bid may not appear immediately. An ended auction's state remains readable through query RPCs while Dex retains the run.

Bids are stored in 50-entry AttributeMap chunks. The oldest whole chunk is deleted as the retention boundary passes it; at most 49 physically retained older entries remain inaccessible. A page cursor is an exclusive sequence number, fixed at the first page's observed total; pages have up to 50 bids, newest first. A cursor that falls outside the current 2,000-bid retention window is rejected. Reads load only the one or two selected chunks; the single batch writer loads the bounded map (at most 41 chunks). No external store or SubFlow is used.

The inactivity timer is rearmed after a batch is processed, not at the exact instant each bid is accepted. A delayed or unavailable Worker can therefore keep a lot open longer than 30 days after the last accepted bid. This implementation does **not** guarantee the requested exact acceptance-time inactivity deadline. During the final queue-drain step, the status may briefly report ended before processing is actually complete; wait for the Flow result when a final state is required. An accepted close request likewise means queued, not that admission has stopped. These are material limitations for a production auction.

`dexcli dev` is a local development server, not a production durability configuration. Production needs a durable Dex Server deployment and a trusted boundary for authentication and seller/bidder authorization. Keep Flow and Step type strings stable while runs remain open.
