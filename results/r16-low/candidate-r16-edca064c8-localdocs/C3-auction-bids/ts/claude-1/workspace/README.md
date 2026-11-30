# Auction lot (Dex, TypeScript)

- `src/auction-flow.ts` – `AuctionFlow`, one Flow per lot (Flow ID = lot ID).
- `src/controller.ts` – `AuctionController`: starts Worker + Client; `openLot`, `placeBid`, `endAuction`, `getLot`, `getBids`.
- `test/auction.test.ts` – integration tests; need a Dex Server (`DEX_FLOW_SERVICE_ADDRESS`, default 127.0.0.1:38801). `npm test`.

## Design
- `placeBid` RPC takes no lock and only publishes to a `bids` Channel, so simultaneous bidders never conflict; the Channel order is acceptance order.
- One `ApplyBids` Step drains up to 50 bids at a time into 50-bid chunks (AttributeMap), waiting with AnyOf(bids, seller end, 30-day Timer). Each loop gets a fresh Timer, so every bid restarts the 30 days.
- Close uses `forceCompleteIfChannelsEmpty`, so bids accepted before the end/timeout are always recorded first; later bids are refused as "not open".
- Chunks wholly older than the newest 2,000 bids are deleted (2,000–2,049 kept).
- Reads use Client attribute reads (no Worker): newest-first pages of 50 with a `before` cursor (stable while new bids arrive).

## Assumptions
- Bid amount: positive finite number (dollars). Bidder: non-blank string. Seller note: any string.
- Ended "how": `ended_by_seller` (with note) or `unsold` (30 days idle). No "sold"/winner concept was specified.
- Paging is cursor-based (`nextBefore`) rather than page numbers.
- A closed run stays readable for Dex's closed-run retention (7 days by default); raise it on the Server if ended lots must be readable longer.
- More than 1000 bids queued unapplied at once makes the Channel refuse; the controller retries with backoff using the bid's request ID (no duplicates).
