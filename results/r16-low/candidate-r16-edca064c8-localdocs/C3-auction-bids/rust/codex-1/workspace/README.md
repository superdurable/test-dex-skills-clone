# Lot auction

One Dex Flow owns each lot. Bid and seller commands enter the same durable
FIFO through unlocked RPCs. A successful bid reply acknowledges the committed
queue append. One Step consumes commands, assigns increasing sequence numbers
and writes the recent bids. Consuming the commands and writing the bids is one
Dex commit. The seller's first close command supplies the note. The Step then
drains every accepted bid, and Dex atomically checks the queue is empty when
it completes the Flow. The same empty-queue guard protects inactivity closure.
The idle wait races the command queue with a durable 30-day Timer, based on the
last accepted bid or the lot's start time.

The bid history uses a circular AttributeMap of 40 buckets of 50 bids, with
monotonic, one-based sequence numbers. The controller reads at most two
buckets per page. A cursor anchors the next page even while newer bids arrive.

## Run locally

Use Rust 1.97 or later and a compatible `dexcli` with `dex-server-zd`.
The project uses the published `dex-sdk` 1.45.8 crate and locks its
dependencies. Build from this directory with `cargo build --locked`.

Start your own local Dex stack on two free ports. For example, if ports
18801 and 18802 are free, run this in one terminal.

```sh
mkdir -p .local
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.local/dex-state" \
  --server-log-folder "$PWD/.local/dex-logs" \
  --connector-config-dir "$PWD/.local/connectors" \
  --connectors-mcp=false --open=false
```

Use the actual gRPC address printed by Dex. Start the Worker in a second
terminal and leave it running while using the controller.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
target/debug/lot-auction worker
```

Run commands in a third terminal with the same address.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
target/debug/lot-auction start lot-42
target/debug/lot-auction bid lot-42 17.50 bidder-1
target/debug/lot-auction bid lot-42 18.75 bidder-2
target/debug/lot-auction status lot-42
target/debug/lot-auction bids lot-42
target/debug/lot-auction close lot-42 "Seller ended bidding"
target/debug/lot-auction wait lot-42 30
target/debug/lot-auction status lot-42
target/debug/lot-auction bids lot-42
```

`bids` returns up to 50 records. Pass its `next_cursor` as the final argument
to get the next older page. A cursor that has aged out returns an empty page.
`close` acknowledges the request, and `wait` returns the terminal result or
times out. `status` reads the current state without waiting.

## Behavior and assumptions

- Amounts are positive USD decimals with up to two fractional digits and
  are stored as integer cents. Bidder IDs must be nonblank after trimming
  and fit in 256 UTF-8 bytes. Closing notes can contain up to 4,096 bytes.
- The lot ID identifies the one auction. The local CLI trusts the operator
  to invoke seller commands. Seller close records the note and leaves all
  accepted bids intact within the retention limit. Sale settlement and
  winner selection are outside the process.
- An accepted bid is durable as soon as its queue append commits. The bid
  list reflects the recorder's latest commit, so a just-accepted bid can take
  a brief moment to appear. The controller automatically retries a full queue.
- Inactivity uses 30 elapsed days from opening or the latest accepted bid.
  A bid that commits while the inactivity close is being decided still counts
  and resets the wait. The empty-queue guard makes that race safe. A running
  Worker is needed for the Step that records a terminal outcome.
- Mutating commands accept an optional request ID and print the ID on
  standard error. Reuse the same ID and arguments for an uncertain retry
  within Dex's recent request-ID window. Delivery can be uncertain after a
  transport failure.
- Ended auctions remain readable while Dex retains their runs. The local Dex
  default retains closed runs for seven days. Set the Server's closed-run
  retention to match the required viewing period.

## Checks

Run `scripts/check` with `dexcli`, `jq`, rustfmt, and Clippy available.
It renders and validates the Flow graph, checks formatting and lint, and
builds the release binary.
