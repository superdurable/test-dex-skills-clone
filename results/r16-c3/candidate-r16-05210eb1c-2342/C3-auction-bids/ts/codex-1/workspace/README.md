# Dex lot auction

Each auction ID identifies one Dex Flow. A shared Attribute lock orders bid acceptance, seller close, and inactivity close. A successful bid RPC commits its sequence number, bid record, highest bid, and refreshed deadline together before it returns a receipt.

Dex stores the newest 2,000 bids in numbered slots. An append overwrites just one slot. Pages use an exclusive sequence cursor so new bids cannot shift a reader's place. A cursor can run out of older bids as those bids age out of the retained window.

The inactivity Step uses a durable Timer. When it wakes, it checks the current deadline under the write lock. If a bid extended the deadline, the Step waits for the new one. A seller close commits its outcome and wakes the Step immediately so it can complete the Flow. A bid or seller close handled at or after the inactivity deadline records the inactivity outcome if the Timer has yet to do so.

## Business rules

- The inactivity window is 30 elapsed days, starting when the lot opens and restarting on every accepted bid. A timeout ends the lot as unsold even if it received bids earlier.
- Any finite, positive USD amount is eligible. There is no minimum increment. Bidder IDs and closing notes must contain non-whitespace text.
- On seller close, the highest bid wins. The earliest accepted bid breaks a tie. The lot is unsold if there were no bids. The Flow retains the highest bid for settlement even after its sequence leaves the browsable window.
- The controller is a trusted local entry point. The caller supplies bidder and auction identities and is responsible for authenticating bidders and authorizing seller actions.
- Auction time uses the controller and Worker clocks. Run both with synchronized clocks. Idle close is recorded when a Worker handles the Timer or an overdue action.

## Run locally

Use Node.js 24 LTS and a compatible `dexcli` with a Dex Server. Install the pinned dependencies and build.

```sh
npm ci
npm run build
```

Start a local Dex server on free ports with its own state directory. The supplied config keeps ended auctions readable for 100 years, measured from close. An existing Dex server uses its configured closed-run retention.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex \
  --zd-config dex-local.yaml --connectors-mcp=false --open=false
```

Set the address from the server's startup output and keep the Worker running in one terminal.

```sh
export DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801
npm start -- worker
```

Use the same address in another terminal. Each command prints JSON.

```sh
npm start -- start lot-42
npm start -- bid lot-42 bidder-a 125.50
npm start -- bid lot-42 bidder-b 140
npm start -- status lot-42
npm start -- bids lot-42
npm start -- close lot-42 "Bidding has ended"
npm start -- status lot-42
```

Pass the returned `nextBefore` value to `bids` for the next older page. When no older bids remain, `nextBefore` is `null`. The TypeScript methods are in `src/controller.ts`. The `start`, `bid`, and `close` commands also accept an optional final request ID. Reuse it for a retry of the same action if the original response was lost. Dex deduplicates RPC retries within the run's recent request-ID window. Use a fresh ID for each new action.

Run `npm run check` to build and validate the Flow Definition Graph.
