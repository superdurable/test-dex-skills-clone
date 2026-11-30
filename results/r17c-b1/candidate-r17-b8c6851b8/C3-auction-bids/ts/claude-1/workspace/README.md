# Auction lot (Dex, TypeScript)

- `src/auction-lot-flow.ts` – `AuctionLotFlow`, one Flow per lot (Flow ID = lot id).
- `src/controller.ts` – `AuctionController`: starts Worker+Client, `openLot`, `placeBid`, `endAuction`, `getLot`, `getBids`.
- `src/smoke.ts` – end-to-end check (`DEX_FLOW_SERVICE_ADDRESS=host:port npx tsx src/smoke.ts`).

Design: bids and the seller's end are commands published to one Channel by lock-free RPCs, so concurrent bids never conflict and keep one total order. A single Step drains the Channel in batches and appends to bid chunks (50 per AttributeMap instance, newest ~2000 kept). Each loop builds a new 30-day Timer (restarted by every bid); if it fires with nothing pending, the lot becomes `unsold`.

Assumptions: amounts are finite positive numbers of dollars; a bid racing the end that was already acknowledged is recorded rather than lost; ended lots stay open as idle Flows so they remain readable beyond closed-run retention; pages use a `before` seq cursor.
