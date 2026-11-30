# Auction house lot (Dex, Rust)

- `src/lot.rs` – `AuctionLotFlow` (one Flow per lot, ID `lot-<id>`).
  - `PlaceBid` RPC validates (bidder present, amount > 0) and publishes to a Channel; no locks, so concurrent bids never conflict.
  - `AwaitBids` Step is the only writer of history: records bids in accepted order, loops (restarting the 30-day unsold Timer), ends on the seller's `EndAuction` note or the Timer. It completes only when the bid queue is empty, so no accepted bid is lost.
  - History: sequentially chunked AttributeMap (50 per chunk, 40 archived chunks + `current`, so >= 2,000 kept; older chunks deleted).
- `src/controller.rs` – open lot, place bid, end auction, lot view (open / ended + how), bid pages (newest first, 50 per page, cursor), unsold-timer skip hook.
- `src/runtime.rs` – Worker + Client bootstrap. `src/main.rs` – demo. `tests/retention.rs` – >2,000 bid check.

Run: `dexcli dev`, then `cargo run` (`DEX_SERVER` overrides 127.0.0.1:8801); `cargo test -- --ignored`.
Amounts are whole US cents. There are no external services, so nothing is stubbed.
