# Auction Flow (Rust / Dex)

This prototype uses released `dex-sdk` 1.45.8. One Flow owns a lot; `PlaceBid` validates and publishes to a durable FIFO Channel. A single Step records bids in sequence and races the channel against a 30-day Timer. Seller closure and expiry complete only when the channel is empty, so accepted queued bids are drained. Pages are 50 bids newest first. The current page and immutable archived 50-bid chunks are AttributeMap instances; expired whole chunks are deleted, while reads filter the oldest partially expired chunk. At most 49 physically retained bids may precede the 2,000-bid visible window.

## Run

Install Rust and a compatible Dex CLI/server. Run `dexcli visualize src/auction.rs --schema-version 2.0 --json --out definitions/auction`, then `dexcli dev --open=false --flow-rendering-dir definitions --zd-data-dir ./dex-data`. Set `DEX_ADDRESS` to the server address printed by the CLI. Build with `cargo build --locked`. Keep a worker running in a terminal with `target/debug/dex-auction worker local`. Run commands in other terminals:

```
target/debug/dex-auction start lot-123
target/debug/dex-auction bid lot-123 alice 1250
target/debug/dex-auction page lot-123
target/debug/dex-auction page lot-123 CURSOR
target/debug/dex-auction close lot-123 'Seller closed the auction'
target/debug/dex-auction state lot-123
```

Amounts are integer US cents, so 1250 means $12.50. Start IDs are unique and cannot be reused. The command response `accepted` means Dex committed the bid to the durable queue; recording is asynchronous, so a page immediately after acceptance may not yet include it. Keep a worker running for processing and timers. A page cursor is an exclusive sequence bound. A cursor that falls outside the retained range is rejected; retry from the newest page if concurrent retention prunes a page during reading. `ending` identifies the seller note or inactivity; an inactivity ending is unsold. The first seller close note wins. The auction actually ends when the queue is drained and completion commits; bids accepted before that completion count, including bids concurrent with a close request. No winning-bid or payment rule was specified. There are no external services or UI, and the controller is a local trusted boundary with no authentication.

## Known limitations

This is not a complete implementation of the requested timing and status contract. The 30-day Timer is rearmed when a queued bid is processed rather than at its acceptance. Worker unavailability or a backlog can delay expiry. The `ending` Attribute can become visible before the final queue drain and Flow completion, so it cannot alone distinguish closing from ended. A production solution needs an acceptance-time durable deadline mechanism and a terminal-status read that distinguishes those states. Retry/unknown-outcome handling for client requests and automatic idempotency of retried bid commands are also not implemented; do not blindly retry an uncertain bid. Startup failure before worker registration can panic during async cleanup. Runtime verification has not covered expiry, high concurrency, retention, crashes, or restart recovery.
