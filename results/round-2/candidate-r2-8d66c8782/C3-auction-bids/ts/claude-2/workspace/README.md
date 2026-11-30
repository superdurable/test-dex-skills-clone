# Auction lot (Dex, TypeScript)

One `AuctionLotFlow` per lot (Flow ID `auction-lot-<lotId>`).

- `src/auction-lot-flow.ts` – the process. `placeBid` / `closeAuction` RPCs only validate and publish to
  Channels (no locks, so concurrent bidders never conflict). `AwaitActivity` is the single writer: it races
  bids, the seller close and a 30-day Timer, records each batch in acceptance order, and loops (fresh Timer).
  Bids are kept in 50-bid chunks; chunks older than the newest 2,000 bids are deleted.
  `EndLot` drains unrecorded bids, records how the lot ended, and completes.
- `src/controller.ts` – starts Worker + Client; `openLot`, `placeBid`, `closeAuction`, `getLot`, `getBids(lotId, before?)`
  (newest first, 50 per page, `olderPageToken` goes back). Reads use retained Attributes, so they work after the lot ends.
- `src/main.ts` – demo driver: `npm run build && node dist/main.js <dexcli dev server address> <suffix>`.

No external services are used, so there is nothing to stub.
