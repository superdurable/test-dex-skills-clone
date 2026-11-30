# Dex auction

Rust application using released `dex-sdk` 1.45.7. One Flow ID represents one lot. Amounts are integer US cents (e.g. 1234 means $12.34). No external services or UI are used.

## Run

Start `dexcli dev --open=false --connectors-mcp=false`, then in another terminal set `DEX_SERVER_ADDRESS` to the address it prints (default `127.0.0.1:8801`). Run `cargo run -- worker` and leave it running; press Enter to stop. In another terminal:

```sh
cargo run -- start lot-123 request-123
cargo run -- bid lot-123 alice 1234
cargo run -- bid lot-123 bob 1500
cargo run -- page lot-123
cargo run -- page lot-123 1  # use the previous response's next token
cargo run -- state lot-123
cargo run -- close lot-123 'Seller closed the auction'
```

`start` takes a stable request ID; use the same ID for retries and a different ID for a different logical start. A successful bid result means Dex committed the bid to its durable Channel, not that its page has already been updated. The return of `close` means the request was queued, not that closure has completed. Read state after the worker processes it. An empty state means initialization is still pending. A failed or timed-out bid call has an uncertain outcome; automatic resubmission can duplicate it because the example has no bid idempotency key.

Each page has up to 50 bids in reverse acceptance order. Pass `next` unchanged as the next token. A cursor can expire as old pages are removed. The current partially filled page can change between reads; archived pages are immutable. The flow keeps at least the latest 2,000 processed bids, and at most 2,049; it deletes whole 50-bid pages. An accepted but unprocessed bid remains in the durable Channel and is not yet included in page reads.

## Model and boundaries

The first Step initializes state. One waiting Step consumes bids FIFO, writes chunks, and waits again. A 30-day durable Timer races the bid and seller-close Channels, with bids first. Seller closure drains accepted bids using `force_complete_if_channels_empty`; when the inactivity timer fires and a bid is already pending, the bid is processed and the timer is rearmed. Invalid bids are rejected synchronously. Channel publication requires no application lock, so simultaneous bidders do not fail due to a shared Attribute lock. The status and chunk deletion are committed as part of the corresponding Step execution; a closed Flow's Attributes remain readable until Dex retention purges it.

There are two important limits to this implementation:

* The inactivity timer starts when a bid is processed by the Worker, rather than at the exact instant the RPC accepts it. A backlog or Worker outage can therefore delay automatic closure. This does not meet a strict 30-day-from-acceptance deadline.
* The finalization Step writes the ending before the conditional completion is resolved. If a bid arrives during that race and forces another drain, a state read can briefly show ended while the Flow is still processing accepted bids. The next bid processing clears that status. A production boundary requiring linearizable status and exact acceptance-time expiry needs additional design and verification.

Run `cargo check`. `dexcli visualize` in the installed CLI does not support Rust, so FDG validation is unavailable. The CLI and Server need compatible versions; `dexcli version check --server ADDRESS` checks their protocol compatibility. The local `dexcli dev` configuration uses strict durability by default; use an appropriately durable Dex Server deployment for production.
