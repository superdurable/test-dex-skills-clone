# Dex auction

Each lot ID identifies one Auction Flow. The controller starts the Flow, submits bids, records seller closure, and reads status and bid pages.

The bid and close RPCs and the inactivity Step share the auction state lock. A bid's sequence, record, and new deadline commit together with deletion of the bid that falls out of the newest 2,000. The controller retries lock contention with the same request ID. The inactivity Step waits until the last known deadline or a seller-close signal. When it wakes, it checks the current state under the same lock and either rearms for the updated deadline or completes with the recorded outcome. The budget of 30 days starts at the Flow start and resets on each accepted bid.

Bid pages load only the requested sequence range from the bid AttributeMap. An exclusive sequence cursor keeps pagination stable when newer bids arrive. Retention can remove older records while someone is paging.

## Run locally

Requires Rust 1.97 or newer and a local Dex Server. This application uses the released `dex-sdk` 1.45.9 from crates.io. Build it with `cargo build --release --locked`.

If you need a local server, choose unused Dex and Web ports and give the server its own state directory. For example,

```sh
mkdir -p .local/demo
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.local/demo/state" --server-log-folder "$PWD/.local/demo/logs" \
  --connectors-mcp=false --open=false
```

In a separate terminal, start the worker using the Dex address printed by the server.

```sh
target/release/dex-auction --server 127.0.0.1:18801 worker
```

After the worker reports readiness, use the controller from another terminal. Its responses are JSON.

```sh
export DEX_SERVER=127.0.0.1:18801
target/release/dex-auction start lot-42
target/release/dex-auction bid lot-42 12.50 --bidder Ada --request-id bid-42-ada-1
target/release/dex-auction status lot-42
target/release/dex-auction bids lot-42
target/release/dex-auction close lot-42 "Seller closed the lot."
target/release/dex-auction status lot-42
```

When `bids` returns a non-null `next_before`, pass that value to `bids lot-42 --before VALUE`. Pages and status are also available after closure for as long as Dex retains the run. The deployment's closed-run retention setting controls that duration.

For each start, bid, or close, supply a distinct `--request-id` for the logical operation if you may need to retry it. On a transport failure, repeat with the original input and ID. The CLI prints the request ID on an infrastructure error. Dex deduplicates within its per-run request-ID window.

## Business assumptions

- Amounts are entered in dollars and stored as integer cents. Any positive amount is eligible, including a bid below a previous one.
- The first inactivity window begins when Dex starts the lot. After 30 days without an accepted bid, the lot is unsold, including when older bids exist. Bid and seller-close races are decided by the order of the committed auction operations.
- Seller closure records the supplied note and the total accepted bid count. The local controller trusts the supplied bidder identity and treats the caller of `close` as the seller.

## Source checks

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --release --locked
mkdir -p .local/fdg
dexcli visualize src/auction.rs --json --lint app --out .local/fdg/auction
```
