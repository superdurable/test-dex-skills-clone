# Auction lot (Dex, TypeScript)

One `AuctionLotFlow` per lot (Flow ID = lot ID).

- `src/auction-lot-flow.ts` – the process. `src/controller.ts` – `startAuctionApplication()` with `openLot`, `placeBid`, `endAuction`, `getLot(lotId, before?)`.
- `src/demo.ts` – real-server journey: validation, 130 concurrent bids, paging, seller end, unsold via skipped Timer, 2,100-bid retention.
- Run: `dexcli dev`, then `npm run demo` (`DEX_FLOW_SERVICE_ADDRESS` defaults to 127.0.0.1:8801). `npm run typecheck`. No external services are used, so nothing is stubbed.

Design: `placeBid` validates and publishes to a Channel (no locks, so concurrent bids never conflict). One Step drains the Channel in FIFO batches, numbers bids, and appends to a sequentially chunked AttributeMap (50-bid chunks; newest 40 archived chunks + the open chunk are kept, i.e. 2,000–2,049 bids). That Step races bids, the seller's closing note and a 30-day Timer, and loops, so each batch restarts the 30 days. Closing Steps use `forceCompleteIfChannelsEmpty`, so bids accepted before the end are recorded first.
Reads use `client.getAttributes` (works after close): status `open | ended(closingNote) | unsold`, total count, newest-first page of 50, and `olderPageToken`.

Assumptions: seller authorization and bidder identity are enforced by the caller upstream; amounts are any positive finite USD number; the seller's note may be empty; a lot is opened by `openLot`; no bid-must-beat-highest rule; bids carry no timestamps. A bid RPC reply of "accepted" in the instant the lot closes can, in a rare race (superdurable/dex#2230), be left unrecorded. Dex rejects bids once the close is recorded, and the controller reports those as refused.
