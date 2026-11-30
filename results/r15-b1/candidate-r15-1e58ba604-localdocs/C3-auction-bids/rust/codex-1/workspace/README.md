# Dex auction

One `AuctionFlow` owns one lot. Its ID is supplied by the controller at start. A durable Attribute stores the last assigned sequence, the inactivity deadline, and the ending, if any. A Bid AttributeMap stores bids by sequence. One commit assigns a sequence, stores the bid, prunes the bid that fell out of the most recent 2,000, and extends the deadline.

`PlaceBid`, `EndAuction`, and the timer's Execute share the same lot-state lock. The controller waits and retries Dex lock conflicts using the same request ID. A successful bid reply means the bid has committed. The seller's RPC commits the note and wakes the timer Step in the same commit. That Step also wakes at the last scheduled deadline, checks the latest deadline under the lock, and either waits again or completes the Flow as unsold. Both mutation handlers check the deadline, including when a Worker has been offline.

`status` reads the committed lot Attribute. Bid pages use an exclusive sequence cursor and load only the relevant bid records. New bids leave the cursor anchored at the same sequence. The read RPC can also serve completed auctions while their runs are retained.

The local controller assumes the caller is authorized to act as the seller or as the named bidder. Every positive decimal USD bid counts, regardless of its relation to previous bids. The seller's note is preserved verbatim and the seller's ending leaves the sale decision unspecified. Thirty days means 30 elapsed 24-hour periods, starting at auction start and restarting at each accepted bid. Ended auctions are readable for the Dex Server's closed-run retention period.

## Run locally

Use Rust 1.97 or newer and a `dexcli` with Rust Flow visualization support. The project pins the released `dex-sdk` crate to 1.45.8.

Build and start an isolated local server. Pick two free ports and a fresh state directory for each independent stack. Keep `dexcli dev` and the worker in separate terminals.

```sh
cargo build --locked
dexcli dev --dex-port=18801 --web-port=18802 --zd-data-dir="$PWD/.local/dex-state" --open=false --connectors-mcp=false
```

```sh
DEX_SERVER=127.0.0.1:18801 target/debug/dex-auction worker
```

Wait for `Auction worker ready`. In another terminal, point the controller at the gRPC address reported by `dexcli dev`.

```sh
export DEX_SERVER=127.0.0.1:18801
target/debug/dex-auction start lot-1
target/debug/dex-auction bid lot-1 --bidder ada --amount 19.25
target/debug/dex-auction status lot-1
target/debug/dex-auction bids lot-1
target/debug/dex-auction end lot-1 --note 'Seller closed bidding'
target/debug/dex-auction status lot-1
```

`status` returns `ending: null` for an open lot and an ending with its reason and timestamp for an ended one. Invalid bids return JSON with an explanation in `reason`. Amounts are plain decimal strings. Read the next page by passing the returned `next_before` to `bids LOT --before CURSOR`. A null cursor ends pagination. If bidding pushes that cursor past the retention boundary before the next read, the response has an empty page and `cursor_expired: true`.

For a transport error on a mutation, the controller prints the request ID. Repeat the same command with `--request-id ID` to recover the reply while Dex retains that ID. The default server window is the most recent 1,000 request IDs per run. Use distinct IDs for distinct logical operations.

The Dex Timer requires a running Worker to commit the idle ending. When a Worker resumes, the stored deadline still applies. Closed auctions remain readable according to `retention.closedFlowDuration` on the Dex Server, which defaults to seven days.

## Verify

```sh
cargo fmt --all -- --check &&
cargo clippy --locked --all-targets -- -D warnings &&
cargo build --locked --release &&
mkdir -p .local/definitions &&
dexcli visualize src/flow.rs --json --out .local/definitions/AuctionFlow &&
jq -e '.valid' .local/definitions/AuctionFlow.json
```

Run the local integration test against your isolated stack with the Worker running. It uses the public controller, including 48 simultaneous bids, a run with more than 2,000 accepted bids, paging after completion, request replay, and real inactivity expiry with a shortened test-only deadline.

```sh
AUCTION_TEST_SERVER=127.0.0.1:18801 cargo test --locked -- --ignored --nocapture
```
