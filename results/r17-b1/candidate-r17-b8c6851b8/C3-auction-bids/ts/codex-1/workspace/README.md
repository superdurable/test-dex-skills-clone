# Dex auction

One Dex Flow owns one lot. The controller starts the run, places bids, ends it on behalf of the seller, and reads status and bid pages. It is a trusted application boundary. The caller supplies the auction ID and bidder identity and is responsible for authenticating bidders and the seller.

The bid and seller-close RPCs and the inactivity Step use the same Attribute lock. A successful bid reply follows the atomic commit of the next sequence, bid record, pruning, and new deadline. The inactivity Step waits on a durable Timer and a coalesced bid signal, then checks the current deadline under the lock. Seller close records the result and schedules a final Step to complete the Flow. Readers use committed Attributes, including after completion. A cursor is an exclusive bid sequence. Pages stay in sequence order when newer bids arrive and can shorten if old bids age out of the retained 2,000.

The 30-day interval starts at auction creation and restarts on each accepted bid. Any finite positive USD amount counts, including bids below earlier bids. A seller close records its note and the accepted bid count. Inactivity ends the auction as unsold. Payment, winner selection, and fulfillment are outside this process.

Bidder IDs are trimmed and capped at 4 KiB so the retained records fit in Dex active state. Amounts use JSON numbers in dollars. Closing notes are strings. Times in the CLI output are Unix milliseconds.

## Run locally

Use Node.js 22 or 24 and a compatible Dex installation. The SDK is pinned in the lockfile. The application was verified against server-zd 0.1.37.

```sh
npm ci
npm run build
```

Start a Dex development server on an available loopback port with its own state directory. The example configuration retains closed auctions for 100 years. Dex records this setting when each Flow starts.

```sh
dex-server-zd dev --listen 127.0.0.1:8911 --data-dir .local/dex-state \
  --config dex-server.yaml --durability strict
```

In another terminal, start the Worker and wait for the registration message.

```sh
DEX_ADDRESS=127.0.0.1:8911 npm run auction -- worker
```

Use the controller from a third terminal.

```sh
export DEX_ADDRESS=127.0.0.1:8911
npm run auction -- start lot-42
npm run auction -- bid lot-42 '{"bidder":"alice","amountUsd":125.50}'
npm run auction -- status lot-42
npm run auction -- bids lot-42
npm run auction -- close lot-42 'Closed by the seller'
npm run auction -- status lot-42
```

Pass a page's non-null `nextCursor` as the final argument to `bids`. The TypeScript entry point is `openAuctionApplication` in `src/controller.ts`. It exposes the same operations and a `close()` function for SDK resource cleanup. Reads work through the controller with the Worker offline. A Worker must be available to handle bids, seller close, and to commit the terminal timeout result. Eligibility uses the persisted deadline. Dex Timers use whole seconds, so the Worker rounds the wait up while checking the exact deadline on bids and seller closes.

Start, bid, and close also accept a caller-supplied request ID as the final argument. Use a unique ID for each logical action and reuse it with the same input when retrying an uncertain response. Bid and close replay is limited to Dex's retained RPC request ID window, which defaults to 1,000 IDs per run.

Run `npm run check` to compile and validate the Flow Definition Graph with `dexcli`.
