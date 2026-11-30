# Dex auction

One Flow owns each lot. A lock-free RPC validates and queues bids and seller close
requests. One Step handles the durable FIFO queue in batches and is the only writer
of auction state. It atomically records each accepted bid and its receipt, updates
the inactivity deadline, and replaces the oldest bid and receipt once the log holds
2,000 entries. The controller confirms bids from committed receipts. A seller
close processes the earlier bids and ends the lot with the supplied note.

## Run locally

Use Node.js 22 or 24 and a Dex CLI with a compatible Dex Server. From this
directory, install the locked dependencies and compile the application.

```sh
npm ci
npm run build
```

Start Dex on two available ports with a state directory reserved for this
application. Keep the state directory between server restarts to preserve
auctions. The supplied config keeps closed auctions readable for 3,650 days.

```sh
dexcli dev -dex-port 18801 -web-port 18802 -open=false -connectors-mcp=false \
  -zd-data-dir "$PWD/.dex-auction/server" -zd-config "$PWD/dex-server.yaml"
```

In a second terminal, start the worker and leave it running.

```sh
DEX_ADDRESS=127.0.0.1:18801 npm start -- worker
```

In a third terminal, run the controller commands. They print JSON.

```sh
export DEX_ADDRESS=127.0.0.1:18801
npm start -- start lot-42
npm start -- bid lot-42 bidder-alex 125.50
npm start -- status lot-42
npm start -- bids lot-42
npm start -- close lot-42 "The seller closed bidding."
npm start -- bids lot-42
```

When a bid page returns a non-null `nextBefore`, pass that value to
`npm start -- bids lot-42 <nextBefore>` to fetch the next 50 older bids.
New bids do not shift the cursor. A cursor into an evicted range can return
a shorter or empty page.

The controller can also be imported from `dist/controller.js` after building.
Call `openAuctionApplication(address, cacheDirectory)` to start a worker and
obtain the controller, or pass `false` as the third argument to use an existing
worker. Call the returned `stop()` when finished.

## Auction rules

- The auction ID identifies one lot. `start` is idempotent while Dex retains
  that auction. The caller is trusted to identify the bidder and to authorize
  seller close requests.
- Any finite positive USD amount is eligible, including one below another bid.
  Bidder IDs must contain non-whitespace text and fit within 1,024 UTF-8 bytes.
  Closing notes must contain non-whitespace text and fit within 8,192 bytes.
  Bids are ordered by their server-assigned sequence. Winner selection and
  settlement are outside this process.
- The inactivity period starts when the lot opens. Each committed bid moves the
  deadline to 30 days after Dex scheduled its acceptance batch. The durable
  timer wakes the worker to record unsold closure. If a worker is offline when
  the timer fires, recording the ending resumes when a worker is available.
- A bid or close can take an optional request ID. Reuse the same ID and inputs
  after an interrupted call. Bid receipts are retained alongside their bids.
  A replay after both the bid and Dex's recent request record have expired can
  be treated as a new bid.
