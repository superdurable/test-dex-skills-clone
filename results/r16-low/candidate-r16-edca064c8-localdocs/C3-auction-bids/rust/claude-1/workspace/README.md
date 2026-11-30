# Auction lot on Dex (Rust)

- `src/flow.rs` – `AuctionLotFlow` (Flow ID = lot ID). RPCs `PlaceBid` / `EndAuction` publish lock-free to one Channel; the `AcceptBids` Step records bids in order, restarts the idle Timer each loop, and closes with `force_complete_if_channels_empty` so every accepted bid is recorded.
- `src/controller.rs` – `open_lot`, `place_bid`, `end_auction`, `lot_status`, `list_bids` (newest first, 50/page, cursor `before_seq`).
- `src/main.rs` – demo; `examples/retention_and_unsold.rs` – retention + unsold check.
- Run: `DEX_SERVER_ADDRESS=127.0.0.1:8801 cargo run` against `dexcli dev`.

Assumptions: amounts stored as integer cents (dollars rounded to the cent; sub-cent rejected); idle period is configurable per lot (default 30 days); bids are kept in 50-bid pages, newest 41 pages retained (2,000–2,050 bids); a bid accepted just before the end commits is still counted; ended lots stay readable for Dex's closed-run retention (7 days default).
