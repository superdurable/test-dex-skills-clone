# Lot auction (Dex, Rust)

Run: `dexcli dev` in one shell, `cargo run` in another (demo in `src/main.rs`).

- `src/auction/flow.rs` – `LotAuctionFlow` (Flow ID = lot ID).
- `src/auction/controller.rs` – start, place bid, end auction, read lot, read bid pages.

Design: `PlaceBid` RPC validates (refuses invalid bids with a reason) and publishes to a Channel with no lock, so
concurrent bids never conflict. `AwaitBids` is the single writer: it records bids in acceptance order, races the
end note and a 30-day Timer, and loops (restarting the 30 days). Bid history = chunked AttributeMap (50 per chunk,
40 archived chunks + `current`, so 2,000–2,049 newest bids kept, older chunks deleted). Closing uses
`force_complete_if_channels_empty`, so bids accepted before the end are recorded first.

Assumptions: amounts are integer US cents; seller authorization is enforced by the caller of `end_auction`
(trusted boundary, not modelled); the ended lot's status stays readable until the Dex retention purges the closed Flow;
no external services are needed, so none are stubbed; the retention (>2,000 bids) path was not exercised in the demo.
