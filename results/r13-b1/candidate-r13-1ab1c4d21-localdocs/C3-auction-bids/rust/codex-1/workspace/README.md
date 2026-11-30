# Dex auction

Each lot is one Rust `Auction` Flow. The controller starts it with a unique lot ID and an initial 30-day inactivity deadline. The Flow has no overall timeout.

`PlaceBid` and `EndAuction` share a Dex Attribute lock with the inactivity Step's Execute method. A bid commits its acceptance sequence, its record, the updated deadline, and removal of the oldest record when needed in one transaction. The controller retries lock conflicts with jitter and the same request ID. Invalid bids receive their validation result immediately. A valid bid can have any positive amount, including a tie or an amount below a previous bid.

The inactivity Step waits on a durable Timer or a close signal. Each bid moves the stored deadline. When a Timer wakes, the Step checks the current deadline under the lock and either closes as unsold or waits for the remaining time. If an action reaches its handler after the deadline, the handler records the inactivity ending under the same lock. Seller close writes the reason and note before acknowledging the request and wakes the Step to finish the run. Both endings preserve the retained bids.

Dex stores one map entry per retained bid, keyed by its acceptance sequence. A page uses an exclusive `before` cursor and loads up to 50 specific entries. Paging skips entries that have aged out due to newer bids. Status and bids are readable for as long as Dex retains the run.

## Run locally

Use Rust and a compatible `dexcli` with `dex-server-zd`. Build with `cargo build --locked`. Choose two free ports and use a dedicated state directory. For example, run these in separate terminals from the project directory.

```sh
mkdir -p .local
dexcli dev --dex-port 18801 --web-port 18802 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.local/dex-state" --server-log-folder "$PWD/.local/dex-logs" \
  --zd-config "$PWD/dex-server.yaml"
```

```sh
export DEX_ADDRESS=127.0.0.1:18801
target/debug/dex-auction worker
```

Once the Worker reports registration, use the controller from another terminal.

```sh
export DEX_ADDRESS=127.0.0.1:18801
target/debug/dex-auction start lot-123
target/debug/dex-auction bid lot-123 '' 25
target/debug/dex-auction bid lot-123 bidder-a 25.50
target/debug/dex-auction status lot-123
target/debug/dex-auction bids lot-123
target/debug/dex-auction end lot-123 'Seller closed the lot.'
target/debug/dex-auction status lot-123
target/debug/dex-auction bids lot-123
```

Pass the returned `next_before` as the last argument to `bids` to get an older page. A null cursor marks the end.

The CLI uses decimal USD and stores integer cents. Bidder IDs are nonblank UTF-8 strings of up to 1,024 bytes. A seller close records the note and leaves sale settlement to the caller. The controller assumes a trusted caller supplies bidder identity and authorizes seller actions. Inactivity is 30 elapsed days from the initial start request or latest accepted bid. Returned times are Unix milliseconds.

The included Dex Server configuration keeps closed runs for 876,000 hours (about 100 years). Other servers apply their own policy. Retain the Dex state directory between restarts. To safely repeat an ambiguous bid or close, supply the same optional request UUID with the same operation and input, within Dex's most recent 1,000 recorded requests for that run. Each new bid needs its own UUID.

Run `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `dexcli visualize src/flow.rs --language rust --flow Auction --json --out - --lint app` to check the source.
