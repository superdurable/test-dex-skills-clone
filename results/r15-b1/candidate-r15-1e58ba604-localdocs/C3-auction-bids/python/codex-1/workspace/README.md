# Auction

Each lot has one Dex Flow and one FIFO channel for valid bids and seller
closes. The queue orders competing actions. Publishing gives the caller a
ticket. A bid is accepted when the single consumer atomically records the bid,
its sequence, and its receipt. A seller close counts bids ahead of it in the
queue. The seller's close sells to the highest bidder when there are bids.
Ties go to the earliest accepted bid. An auction with no bids closes unsold.
An inactivity close is always unsold.

Dex owns the bid ledger and receipts. The ledger stores exactly the last 2,000
bids once full, in chunks of 50, and keeps the leading bid as a separate
summary. A page uses an exclusive sequence cursor so later arrivals cannot
shift its results. A slow reader may reach the retention boundary while paging.

A durable timer starts at opening and resets on an accepted batch of bids.
When it fires, an atomic queue-empty check lets already queued actions finish.
The admission RPC checks the recorded deadline even if the Worker handles the
timer late. A full channel produces backpressure and the controller retries
with the same request ID. Ambiguous submissions return their ticket for a
receipt lookup. Receipts expire with their bids. These rules keep the queue,
ledger, and receipt storage bounded through arbitrarily many bidding rounds.

This local controller is a trusted caller. Its caller supplies the bidder
identity and is responsible for authorizing the seller action. Amounts are
positive finite decimal US-dollar values and are stored exactly.

## Run locally

Install Python 3.11 or later, uv, and a protocol-compatible `dexcli` and
`dex-server-zd`. The application pins the released `dex-python-sdk==1.45.17`.
Run these commands from this directory.

```sh
uv sync --locked
dexcli visualize auction.py --json --out .local/definitions/Auction
```

Start a local Dex Server in its own terminal. Replace the example ports if
they are taken. Use a state directory dedicated to this auction application.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-data" \
  --flow-rendering-dir "$PWD/.local/definitions" --connectors-mcp=false --open=false
```

Start the Worker in a second terminal and wait for its registration message.

```sh
.venv/bin/python controller.py --server 127.0.0.1:18801 worker
```

Use the same address for each controller command. Each lot ID identifies one
auction. Repeating `start` for the same retained lot returns the existing run.

```sh
.venv/bin/python controller.py --server 127.0.0.1:18801 start lot-42
.venv/bin/python controller.py --server 127.0.0.1:18801 bid lot-42 Riley 12.50
.venv/bin/python controller.py --server 127.0.0.1:18801 bids lot-42
.venv/bin/python controller.py --server 127.0.0.1:18801 status lot-42
.venv/bin/python controller.py --server 127.0.0.1:18801 close lot-42 "Bidding concluded"
```

Use `bids lot-42 --before N` with the previous page's `next_before` value.
A null cursor marks the end of the retained bids. The controller returns
`accepted` with a sequence number after the bid commits, or `refused` with a
reason. With `--wait 0`, it returns as soon as Dex queues the action. If the
confirmation wait expires, the ticket remains usable with
`receipt lot-42 TICKET --after-sequence N`, using the returned `after_sequence`.
An `unconfirmed` result with no sequence fence also supports lookup by ticket.

Bidder names, amount strings, and closing notes support up to 4,096 UTF-8
bytes each. Closing notes must contain text. A Worker must be available to
record the result of a fired timer, and the timer is durable across Worker
restarts. Closed-lot reads are available for the Dex Server's configured
closed-run retention period, seven days by default in `dexcli dev`.
