# Dex auction

One `AuctionFlow` owns each lot. The lot ID is the Flow ID. The controller starts
it with an initial inactivity deadline and exposes bid, seller close, status,
and bid-page operations.

## Process model

- The bid RPC validates the bidder and the exact decimal USD amount. All valid
  amounts may be accepted, including bids below a previous bid.
- The bid RPC, seller close RPC, and expiry Step share the auction state lock.
  Each accepted bid commits its sequence number, its record, and the new
  inactivity deadline together. The controller retries lock contention with
  jitter and keeps the same request ID.
- A 2,000-slot Dex AttributeMap holds the newest bids. Each write replaces at
  most one old bid. A page reads at most 50 bid slots and uses the exclusive
  sequence cursor to keep subsequent pages stable as new bids arrive.
- A durable Step waits for the inactivity deadline or a seller-close signal.
  A bid moves the saved deadline. A previously armed Timer that wakes early
  checks that deadline and waits for the remaining time. The Step commits the
  inactivity outcome and completes the Flow, or completes with the seller's
  already committed outcome. Dex retains the attributes of the completed run
  according to the server's closed-run retention setting.
- The auction opens on start. The first 30-day window begins then. A bid or
  seller close reaching admission at or after the saved deadline sees the
  auction as ended unsold, including while the expiry Step is catching up.

The controller is a trusted local caller. It supplies the bidder identity and
invokes seller close on the seller's behalf. A seller close records a text note
and leaves the disposition to the seller. There are no external effects.

## Run locally

Use Python 3.11 or newer and a compatible `dexcli` with `dex-server-zd`.
Install the released packages and check the source and Flow graph.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
make check
```

In one terminal, start a local Dex server. The example configuration retains
ended auctions for ten years. Use free ports and a dedicated state directory.

```sh
dexcli dev -open=false -connectors-mcp=false -dex-port 18801 -web-port 18802 \
  -zd-data-dir .dex/local-data -zd-config dex-dev.yaml \
  -server-log-folder .dex/local-logs -flow-rendering-dir .dex/definitions
```

In another terminal, run the Worker against the server address Dex printed.

```sh
export DEX_SERVER=127.0.0.1:18801
.venv/bin/python controller.py worker
```

Use the same `DEX_SERVER` for the controller commands.

```sh
export DEX_SERVER=127.0.0.1:18801
.venv/bin/python controller.py start lot-42
.venv/bin/python controller.py bid lot-42 --bidder alice --amount 125.50
.venv/bin/python controller.py bid lot-42 --bidder bob --amount 0
.venv/bin/python controller.py status lot-42
.venv/bin/python controller.py bids lot-42
.venv/bin/python controller.py close lot-42 --note "Seller ended the auction."
.venv/bin/python controller.py status lot-42
```

For an older page, pass the preceding page's `next_before` to
`controller.py bids lot-42 --before NUMBER`. A null cursor means there are no
older retained bids. Start, bid, and close also accept `--request-id` so a
caller can repeat the same logical operation after an uncertain response.
Dex remembers only a bounded window of request IDs for mutations of each run.

The Worker can restart while an auction is open. Its timer and accepted bids
remain in Dex's server state. Keep the same Dex state directory across server
restarts to keep those runs.
