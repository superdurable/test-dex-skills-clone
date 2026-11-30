# Dex auction

One Dex Flow owns one lot. A bid RPC validates the bid, then uses the auction
lock to allocate a sequence, store the bid, advance the inactivity deadline,
and drop any bid beyond the newest 2,000 in one durable commit. The same lock
orders seller closure and timer expiry with bid acceptance. The durable
inactivity Step wakes at its scheduled time and checks the latest deadline
before closing or rearming. A seller closure or an RPC that observes expiry
commits the outcome and schedules completion. Read-only RPCs serve status and
newest-first bid pages from retained Dex state.

## Run locally

Use Rust 1.97 or later and a compatible `dexcli` with `dexcli dev`. Build
from this directory with `cargo build --locked`, or install with
`cargo install --path . --locked`.

Start Dex on free ports with a dedicated state directory. Substitute free
ports for 8801 and 8802 if needed.

```sh
dexcli dev --open=false --connectors-mcp=false \
  --dex-port 8801 --web-port 8802 \
  --zd-config dex-dev.yaml --zd-data-dir "$PWD/.dex-local" &
DEX_PID=$!
printf '%s dexcli\n' "$DEX_PID" >> .dex-local-pids
```

Once Dex is ready, start the Worker and wait for its ready message.

```sh
target/debug/dex-auction --server 127.0.0.1:8801 worker &
AUCTION_WORKER_PID=$!
printf '%s worker\n' "$AUCTION_WORKER_PID" >> .dex-local-pids
```

Run the controller commands below from this directory. The default
`--server` is `127.0.0.1:8801`. Pass the chosen address if you changed ports.

```sh
target/debug/dex-auction start lot-42
target/debug/dex-auction status lot-42
target/debug/dex-auction bid lot-42 --bidder ada --cents 2500 --request-id bid-001
target/debug/dex-auction bid lot-42 --bidder lin --cents 2800 --request-id bid-002
target/debug/dex-auction bids lot-42
target/debug/dex-auction close lot-42 --note 'Seller closed the lot' --request-id close-001
target/debug/dex-auction status lot-42
```

Replies are JSON. A bid response gives the committed sequence and bid on
acceptance, or the reason for rejection. For another bid page, pass
`--before <next_before>` using the value returned by `bids`. The cursor is
exclusive, so newer bids leave subsequent pages anchored. A cursor older
than the retained records returns an empty page.

To stop this local session, signal only the Worker and Dex CLI PIDs recorded
above. The CLI manages its own Dex Server child.

```sh
kill -TERM "$AUCTION_WORKER_PID"
wait "$AUCTION_WORKER_PID"
kill -TERM "$DEX_PID"
wait "$DEX_PID"
```

## Behavior and assumptions

- Amounts are whole US cents. A bidder ID is required after trimming
  whitespace and may be up to 512 UTF-8 bytes. A closing note may be up to
  4,096 bytes.
- The 30-day window starts at opening and restarts on every accepted bid.
  Positive bids can be any amount. Seller closure records the note and
  preserves accepted bids. Inactivity ends the lot as unsold even when
  earlier bids exist. Winner selection and payment are outside the process.
- The controller assumes trusted local callers supply the bidder identity
  and invoke seller actions. A lot ID identifies one retained Dex run.
  `dex-dev.yaml` retains ended auctions for 3,650 days. The same Dex state
  directory must be reused across restarts.
- The controller automatically retries Dex lock conflicts. If a submission
  returns a transport error with an unknown outcome, repeat the same
  command with the request ID printed in the error. Dex deduplicates within
  its retained request-ID window, which is 1,000 recorded requests per run.
  Give each new bid or close a distinct request ID.
- Dex and the Worker must be running to record completion and answer
  queries. Bid and close admission check the persisted deadline, including
  when a timer is still catching up after downtime.

## Verify

```sh
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
dexcli visualize src/auction.rs --flow AuctionFlow --lint app --json --out -
AUCTION_TEST_DEX=127.0.0.1:8801 cargo test --locked --lib -- --ignored --nocapture --test-threads=1
```

The live tests use an isolated local Dex server and unique lot IDs. They
exercise a 128-way bid burst, sequence and retry semantics, cursor stability,
retention after 2,105 bids, seller closure, and a shortened initial deadline.
