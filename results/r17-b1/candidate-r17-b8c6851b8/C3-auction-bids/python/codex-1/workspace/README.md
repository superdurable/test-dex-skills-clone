# Dex lot auction

One durable Dex Flow owns each auction. Its bid RPC validates the request, then
uses the auction Attribute lock to assign the next sequence and commit the bid
and inactivity deadline together. A 2,000-slot AttributeMap ring replaces only
the oldest bid on each wrap. Pages read at most 50 slots and use bid sequences
to verify that a slot still contains the requested bid.

The seller RPC and the inactivity Step share the admission lock with bids.
The Step waits for a durable timer or a seller-close signal. A timer waking at
an earlier deadline uses the latest committed deadline to decide whether to
close or wait again. Status and mutation decisions enforce the cutoff even
while the Worker is catching up.

## Run locally

Install the project with Python 3.11 or newer.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
```

The application requires a Dex Server. For a local run, start Dex on two
unused ports and give it a dedicated state directory. The example uses
`dexcli` 1.48.1 with its bundled Dex Server 0.1.37.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex-local" --open=false --connectors-mcp=false
```

In another terminal with the virtual environment activated, run the Worker.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
lot-auction worker
```

With the Worker registered, use the controller from a third terminal.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
lot-auction start lot-1
lot-auction bid lot-1 bidder-42 125.50
lot-auction status lot-1
lot-auction bids lot-1
lot-auction end lot-1 "Seller closed bidding."
lot-auction status lot-1
```

`bids` returns up to 50 bids newest first. When `next_before` is present,
pass it unchanged to `lot-auction bids lot-1 --before NUMBER`. New bids do not
shift that cursor. If the retention window moves past it, the page can be
shorter or empty. Ended auctions remain readable for the Dex Server's
closed-run retention period.

The same operations are available as asynchronous methods on
`AuctionController`, through `open_controller` in
`lot_auction.controller`. Bid and seller close accept an optional
`--request-id` or Python `request_id`. For a retry after a transport failure,
reuse the same ID and input. Dex deduplicates within the run's bounded
request-ID history. The CLI reports the ID it used on a service error.

## Business assumptions

- Every positive finite decimal amount is eligible, regardless of earlier
  amounts. Amounts are stored as decimal strings to preserve their precision.
- Acceptance order is the order of committed admissions. A bid that takes the
  admission lock after closure or at the inactivity deadline is refused.
- The initial inactivity period starts when Dex starts the auction. Each
  accepted bid starts a new 30-day period. An inactivity close is unsold
  even when the auction received earlier bids.
- A seller close records the note and reason. The controller exposes trusted
  local commands and leaves identity checks, winner selection and settlement
  to its caller.

## Source check

```sh
python -m compileall -q lot_auction && dexcli visualize lot_auction/process.py --python "$(command -v python)" --json --out - | python -c 'import json, sys; sys.exit(0 if json.load(sys.stdin)["valid"] else 1)'
```
