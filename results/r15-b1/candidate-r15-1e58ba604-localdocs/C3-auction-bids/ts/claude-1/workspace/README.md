# Auction lot (Dex, TypeScript)

- `src/lot-flow.ts` – `AuctionLotFlow` (Flow ID = lot ID), Steps, RPCs.
- `src/controller.ts` – `AuctionController`: `start`, `openLot`, `placeBid`, `endAuction`, `getLot`, `listBids`, `expireNow`, `waitForEnd`, `stop`.
- `src/demo.ts` – end-to-end run: `npm run build && DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npm run demo`.

Design: bids and the seller's end command are published (no lock) to one Channel, so concurrent bidders never conflict and order is the acceptance order. One Step drains up to 50 at a time into 50-bid chunks (AttributeMap), keeps the newest 41 chunks (>= 2,000 bids), and races a 30-day Timer that restarts each batch. Closing: ending drains all queued bids first (forceCompleteIfChannelsEmpty).

Assumptions: amounts are US dollars as positive finite numbers; bids racing the seller's end are accepted and recorded if the RPC returned accepted, later ones are refused "lot has ended"; "unsold" = 30 days without a bid (even if earlier bids exist); closed lots stay readable only for Dex's run retention (7 days default); a full 1000-message queue is retried with backoff, then `BidTemporarilyUnavailable` (bid not stored).
