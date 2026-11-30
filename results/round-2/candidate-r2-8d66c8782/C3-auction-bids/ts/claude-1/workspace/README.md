# Auction lot (Dex, TypeScript)

- `src/auction-flow.ts` – `AuctionFlow`, one Flow per lot (`lot-<id>`).
- `src/controller.ts` – `AuctionController`: starts Worker+Client, `openLot`, `placeBid`, `endAuction`, `getLot`, `getBids(lotId, before?)`.
- `src/demo.ts` – end-to-end check against `dexcli dev` (`npx tsx src/demo.ts`).

Design: `placeBid` validates and publishes to a Channel (no locks, so concurrent bidders never conflict). One waiting Step
races bids, the seller's end request and a 30-day Timer; it records bids in acceptance order into a chunked AttributeMap
(50 per chunk, newest 2,000 kept, older chunks deleted), then loops, which restarts the Timer. Ending drains
unrecorded bids first. Pages use a sequence-number token. There is no external service to stub.
Seller identity is not checked here; enforce it in front of `endAuction`.
