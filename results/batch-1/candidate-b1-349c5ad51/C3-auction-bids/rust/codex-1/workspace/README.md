# Auction prototype

This is an incomplete Rust/Dex prototype. It uses `dex-sdk` 1.45.7 and was built with Rust 1.97.1 and dexcli 1.48.0. It has not been validated for production or for the full requested concurrency and 30-day semantics.

Run `dexcli dev -open=false -connectors-mcp=false`, set `DEX_ADDRESS` to the printed server address (for example `http://127.0.0.1:8801`), and keep `cargo run -- worker` running in another terminal. Commands are `cargo run -- start ID REQUEST_ID`, `cargo run -- bid ID BIDDER CENTS`, `cargo run -- close ID NOTE`, `cargo run -- state ID`, and `cargo run -- bids ID [BEFORE]`. Amounts are integer US cents. A bids response includes an exclusive sequence cursor for the next page. Keep the worker running for asynchronous command processing. The CLI itself also starts a worker for each invocation.

`cargo check` checks the code; `dexcli visualize src/auction.rs --schema-version 2.0 --json --out /tmp/auction-fdg` renders the graph.

## Design and known gaps

One Auction flow owns status, an ordered durable command channel, and an AttributeMap of 50-bid chunks. The admission RPCs serialize with closure on the status lock; the controller retries lock conflicts. A single step records bids and keeps 40 full chunks plus the current partial chunk. The reader restricts results to the latest 2,000 recorded bids. Closing changes admission state and enqueues the close marker in the same transaction.

This is not a completed implementation of the requested guarantees:

* The timer is rearmed when a queued bid is processed, rather than exactly when accepted. A delayed worker or backlog can extend the inactivity period; admission around an elapsed timer also needs a proven atomic deadline boundary.
* A transport failure after a bid may leave its outcome unknown. The controller has no bid request ID or reconciliation mechanism, so a caller cannot safely retry an ambiguous submission without risking a duplicate.
* The state and page reads reflect processed bids, not necessarily every accepted bid still in the durable queue. Page reads have not been tested under sustained concurrent writes or pruning.
* Concurrent admission, seller-close and timer races, retention at scale, restarts, and end-to-end closure remain unverified. The local development server became unavailable during the closure check.
* The example CLI is not an authorization boundary. It does not authenticate a seller or bidders.
