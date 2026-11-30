# Dex lot auction

One `LotAuction` Flow owns a single lot. The TypeScript controller starts it, submits a bid, closes it with the seller's note, and reads its status and bid history. The controller is intended for trusted local callers, who authorize seller actions and supply bidder identifiers.

The auction Attribute holds the last accepted sequence number, the highest bid, the inactivity deadline, and the ending. A 2,000-slot AttributeMap stores the bids. A bid RPC writes one slot and the auction Attribute in the same commit. Every auction writer uses the same Dex lock. The controller retries contention with the same request ID and acknowledges a bid only after Dex commits.

The `AwaitAuctionEnd` Step waits for a seller-close signal or a durable Timer. The seller RPC commits the ending and the signal together. Each accepted bid moves the stored deadline to 30 days from acceptance. If a Timer fires for an earlier deadline, the Step reads the current deadline under the shared lock and rearms. Bid and seller RPCs check the same deadline, so a delayed Timer cannot extend bidding. The Flow has no overall timeout and no external effects.

Every positive finite USD amount is valid with a nonblank bidder identifier. Equal or lower bids are accepted. Seller close awards the lot to the highest bidder, with the earliest bid winning a tie. A seller close without bids and an inactivity close are both unsold. The auction keeps the leading bid as a result summary even if that bid ages out of the history. Inactivity is measured in elapsed 24-hour days and starts at opening.

## Run locally

Use Node.js 22 or 24, a compatible `dexcli`, and the released TypeScript SDK pinned in the lockfile. The CLI commands print JSON and use a separate pull Worker. Start Dex on two free ports, for example 18801 and 18802.

```sh
npm ci
npm run build
mkdir -p .local
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex-state \
  --zd-config dex-local.yaml --server-log-folder .local/dex-logs \
  --connector-config-dir .local/connectors --connectors-mcp=false --open=false
```

In a second terminal, run the Worker with `DEX_SERVER_ADDRESS=127.0.0.1:18801 npm start -- worker`. In another terminal, run the controller commands.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
npm start -- start lot-7
npm start -- bid lot-7 bidder-ada 125.50
npm start -- read lot-7
npm start -- close lot-7 "Bidding closed by the seller"
npm start -- read lot-7
```

To page back, pass the returned `nextCursor` to `npm start -- read lot-7 <cursor>`. Each page contains up to 50 bids newest first. The cursor is exclusive, so later bids do not shift the pages already being read. A bid that ages out between page requests falls outside the available history. Reads of retained auctions work after completion and with the Worker offline.

The programmatic controller lives in `src/controller.ts` and is wired by `openAuctionApplication` in `src/application.ts`. `startLot` is idempotent for a lot ID while Dex retains it. Each bid or close can take a caller-supplied operation ID. If a write returns a transport error, its outcome can be unknown. Retry the same input with the same operation ID while Dex still retains the request ID. Dex's default replay window covers the latest 1,000 recorded request IDs per run. The supplied local Dex configuration retains closed lots for 36,500 days, and the same retention should be configured on a server that hosts this application.

Run `npm run --silent render` to check and print the Flow Definition Graph.
