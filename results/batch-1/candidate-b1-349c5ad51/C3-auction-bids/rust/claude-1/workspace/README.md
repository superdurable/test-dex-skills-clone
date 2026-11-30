# Auction house

One durable Dex Flow per lot (`AuctionLotFlow`, Flow ID = lot ID), Rust, `dex-sdk` 1.45.7.

- `src/lot.rs` – the Flow, Steps, RPCs, schema (`dexcli visualize src/lot.rs --lint app`)
- `src/controller.rs` – `AuctionController`: start lot, place bid, end auction, read bid pages, read status
- `src/runtime.rs` – registry, Worker, Client; `src/main.rs` – demo run
- `tests/retention.rs` – 2,650 concurrent bids; checks retention and ordering

Run: `dexcli dev` in one terminal (keep its stdin open), then `cargo run` and `cargo test -- --nocapture`.

Design: `PlaceBid` validates and publishes to a Channel (no locks, so concurrent bids never conflict).
`AwaitActivity` is the only writer of history: it records bids in acceptance order into 50-bid chunks
(2,000+ newest kept, older chunks deleted), then loops, restarting the 30-day Timer. `EndAuction` or the
Timer ends the lot; bids already accepted are recorded before the Flow completes.
Amounts are US cents. There are no external services, so nothing is stubbed.
