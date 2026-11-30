# Auction lot (Dex, TypeScript)

- `src/auction-flow.ts` – `AuctionFlow`, one Flow per lot (Flow ID = lot ID).
- `src/controller.ts` – `AuctionController`: `openLot`, `placeBid`, `endAuction`, `getStatus`, `getBids(lotId, cursor?)`.
- `src/demo.ts` – run: `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npx tsx src/demo.ts`.

Design: `placeBid` validates and publishes to a Channel with no lock, so concurrent bidders never conflict.
One Step consumes the Channel in FIFO order, assigns gap-free sequence numbers and stores bids in
50-bid immutable chunks (AttributeMap) plus a tail; chunks beyond the newest 40 are deleted (>= 2000 kept).
Each loop iteration waits on bids, the seller's end request and a fresh 30-day Timer, so every bid restarts it.
Ending (seller or timeout) sets the status, then closes only when the bid Channel is empty (otherwise a drain Step
records the leftovers first); once closing, publishes fail, so every accepted bid is recorded and none is lost.
Readers use Client Attribute reads (no Worker, no locks): `getBids` pages newest first, 50 per page, by cursor.

Assumptions: a quiet 30 days ends the lot as `unsold` even if it had bids; amount is a positive finite number of USD;
a bid racing the end is either recorded or refused ("auction has ended"); a burst over 1000 undrained bids gets
RESOURCE_EXHAUSTED, which the controller retries with backoff; a closed lot stays readable for the server's closed-run
retention (7 days by default), after which Dex purges it.
