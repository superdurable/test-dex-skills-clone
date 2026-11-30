# Auction house

One Dex Flow owns one lot. Bid and seller-close RPCs take the same Dex Attribute
lock. A bid commits its sequence, ring slot, updated deadline, and leading bid
before the controller acknowledges it. The inactivity Step checks the latest
deadline under the same lock, then completes the Flow or waits again. The seller
stores the closing result and signals that Step in the same commit.

The latest 2,000 bids occupy numbered slots in an AttributeMap. A read uses a
monotonic sequence cursor and loads up to 50 slots. The leading bid is also kept
as a summary so a seller can close on the highest bid even after that bid has
aged out of the list.

## Run locally

Use Node.js 22 or 24 and a compatible `dexcli`. Pick two unused loopback ports
before starting Dex. The example uses 18801 and 18802.

```sh
npm ci
npm run build
mkdir -p .local

dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir "$PWD/.local/dex-state" \
  -server-log-folder "$PWD/.local/dex-log" -zd-config "$PWD/dex-server.yaml" \
  -open=false -connectors-mcp=false &
DEX_PID=$!
printf '%s\n' "$DEX_PID" > .local/dex-dev.pid

export DEX_SERVER_ADDRESS=127.0.0.1:18801
node dist/main.js worker &
WORKER_PID=$!
printf '%s\n' "$WORKER_PID" > .local/worker.pid
```

Keep the Worker running so inactivity can complete a lot between commands.
After the Worker reports ready, the commands print JSON to stdout.

```sh
npm run auction -- start lot-42
npm run auction -- bid lot-42 alice 19.50 bid-42-1
npm run auction -- bid lot-42 "" 10
npm run auction -- status lot-42
npm run auction -- bids lot-42
npm run auction -- close lot-42 "Thank you for bidding" close-42-1
npm run auction -- status lot-42
```

If a page returns a non-null `nextCursor`, pass it as the final argument to
`bids` for the next page. Stop the processes you launched with `kill -TERM "$WORKER_PID"` and `kill -INT "$DEX_PID"`.
The TypeScript entry point is `openAuctionApplication` in
`src/controller.ts`. It returns the same controller used by the CLI.

## Auction rules and assumptions

- A lot ID identifies one auction. This is a trusted local controller. Whoever
  invokes the seller command is treated as the seller.
- Bidder identifiers are nonblank strings with up to 8 KiB of JSON-encoded data
  so all 2,000 records fit in Dex. Amounts are finite positive numbers in USD.
  Any valid bid can be accepted while open. A seller close awards the lot to
  the highest bidder, with ties going to the earliest accepted bid. A seller
  close with zero bids and every inactivity close are unsold.
- The first deadline is 30 days from opening. Each accepted bid starts a new
  30-day period. Acceptance and closure are ordered under one Dex lock. The
  controller retries contention without returning a busy result.
- Start a fresh bid list to see new bids. A cursor continues toward older
  sequences. If bids age out between requests, the last page can be shorter.
- Supply an optional request ID for a bid or close you may need to replay
  after an interrupted response. Reuse it only for that command. Replay is
  covered by Dex's bounded request-ID window.
  [Dex request-ID semantics](https://docs.superdurable.io/reference/server/runtime-data/#rpc-request-ids)
- The supplied server config keeps closed auctions readable for 36,500 days.
  Dex applies this setting at Flow creation. The live bid ring has its own
  independent 2,000-bid limit.
  [Dex closed Flow retention](https://docs.superdurable.io/reference/server/configuration/#retention)
