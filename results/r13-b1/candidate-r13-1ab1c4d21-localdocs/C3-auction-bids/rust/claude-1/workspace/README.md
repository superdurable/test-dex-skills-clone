# Auction lot (Dex, Rust, dex-sdk 1.45.8)

One Flow (`LotFlow`) per lot; Flow ID = lot ID. Code: `src/lot.rs` (Flow), `src/controller.rs` (start Worker, actions, reads), `src/main.rs` (demo).

Run: `dexcli dev --dex-port P ...`, then `AUCTION_DEX_ADDR=127.0.0.1:P cargo run`.

Actions: `open_lot`, `place_bid`, `end_auction`, `read_lot(before_seq)` (50 per page, newest first, status + closing note).

Assumptions
- Amounts are integer US cents (`amount_cents`); bidder is a non-blank string. Invalid bids are refused immediately with a reason (controller and RPC both validate).
- Bids/End go lock-free through one FIFO Channel, drained by one Step, so acceptance order = Channel order and concurrent bidders never conflict. The controller retries transient errors with one stable request ID per bid. Channel cap is 1000 pending; beyond that bids are retried, then reported "temporarily unavailable" (never silently dropped).
- A bid accepted (RPC success) before the Flow actually closes is always recorded, even if it queued behind the seller's End; the Flow closes only when the queue is empty. Bids after that are refused ("auction has ended").
- Idle timer is 30 days, re-armed on every drain pass (`idle_timeout_secs` in `LotSpec` overrides, for tests). Unsold if it fires with nothing queued.
- Only the newest 2,000+ bids are kept (chunks of 50; whole old chunks deleted).
- Closed lots remain readable for the Server's retention (7 days by default); after that reads fail with not-found.
- Not done: `dexcli visualize` check was not run; no authentication.
