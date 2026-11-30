# Dex auction

One `AuctionFlow` owns each lot, identified by its auction ID. The flow starts open with a 30-day inactivity deadline and no overall timeout. Bid and seller-close RPCs and the inactivity Step share the auction-state lock. Each accepted bid commits its sequence number, bid record, and renewed deadline together. A looping durable Timer rechecks the current deadline under that lock. Seller closure commits the note and end status before a final Step completes the run.

Dex holds the latest 2,000 bid records in a rolling AttributeMap and stores the latest sequence number separately. The controller asks for at most 50 bid slots per page and uses sequence numbers as exclusive cursors. It checks sequence numbers against slot reuse while paging. Closure preserves the retained bids.

All operations use the Dex SDK. There are no external effects. The controller retries lock contention with the same request ID, and Dex handles Step retries.

## Run locally

Use Python 3.11 or newer and a `dexcli dev` with a compatible Dex Server
that supports queued RPC locks. Install the application and its declared
dependencies in a virtual environment.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Start a local Dex instance on two free ports. Keep the state directory to
preserve the auctions across server restarts. The included configuration
retains closed auctions in Dex for ten years.

```sh
dexcli dev --open=false --connectors-mcp=false \
  --dex-port 18801 --web-port 18802 \
  --zd-data-dir .dex-auction/server --server-log-folder .dex-auction/logs \
  --connector-config-dir .dex-auction/connectors --zd-config dex-dev.yaml
```

In a second terminal, run the worker. Leave it connected so Dex can process
the inactivity timer and new actions.

```sh
. .venv/bin/activate
export DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801
dex-auction worker
```

In a third terminal, run the controller using the same address.

```sh
. .venv/bin/activate
export DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801
dex-auction start lot-001
dex-auction bid lot-001 --bidder alice --amount 125.50 --request-id alice-first
dex-auction bid lot-001 --bidder bob --amount 120.00
dex-auction status lot-001
dex-auction bids lot-001
dex-auction close lot-001 --note "Seller closed bidding."
dex-auction status lot-001
```

The controller prints JSON. A refused bid or close returns exit code 2
with a reason. An invocation or service error returns exit code 1. Pass the
previous page's `next_before` as `--before` to get older bids. A null cursor
marks the end of the retained list. New bids can displace old pages while
someone is browsing.

## Business assumptions

- The inactivity period starts when the lot opens and resets only on an
  accepted bid. Bid admission enforces the stored cutoff even if the durable
  Timer has yet to be processed by a worker.
- Amounts are finite, positive US dollar decimals. The auction accepts lower
  or equal bids and preserves the accepted sequence. Seller closure records
  the closing note and leaves any settlement to the seller. Inactivity records
  an unsold outcome.
- The CLI is a trusted local controller. Its operator supplies bidder identity
  and performs seller actions. Auction IDs identify single lots.
- Reuse a request ID only for a retry of the same bid or close with identical
  input. Dex replays the result while the ID is in its recent-request window
  (1,000 requests by default). The newest 2,000 bid records are retained
  independently of that window.

To validate the Flow Definition Graph, run
`dexcli visualize dex_auction/flow.py --json` and check `valid`.
