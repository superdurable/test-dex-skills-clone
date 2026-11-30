# Dex auction

One Dex Flow owns one lot. The Python controller is an in-process API: start an auction, submit a bid, close it, read its state, and read bid pages. It has no UI or external service dependencies. Amounts are **integer US cents**; for example, $12.34 is `1234`. Fractional cents are rejected.

## Run

Use Python 3.11 or later and a compatible Dex Server. Install and start a local server in a separate terminal:

```sh
python3.12 -m venv .venv
.venv/bin/pip install .
dexcli dev -open=false -connectors-mcp=false
```

Then use the controller (the ID and request ID must remain stable when retrying a start):

```python
from auction.controller import AuctionController

with AuctionController() as auctions:
    auctions.start('lot-42', 'start-lot-42')
    print(auctions.bid('lot-42', 'bidder-1', 1234))
    page = auctions.bids('lot-42')
    while page.next_before is not None:
        page = auctions.bids('lot-42', before=page.next_before)
    print(auctions.close('lot-42', 'Thank you for bidding'))
    print(auctions.state('lot-42'))
```

The controller hosts a Worker for the duration of the context. Run at least one compatible Worker while auctions are active; Dex persists the state and timers across restarts. Configure `server_address` and a per-process `cache_dir` on the controller as needed. The local development server's default strict durability is required for its acknowledgement to survive a machine crash; deploy persistent Dex storage with equivalent durability for real use.

## Behavior and boundaries

* A bid is accepted only when its locked RPC commits the bid and its sequence number together. Concurrent conflicts are retried by the controller until resolved; the ordering is the committed order. A seller close and the inactivity handler use the same lock. The last 2,000 bids are retained in durable Flow state, and `total_bids` remains cumulative. Dex's bounded history is not the business record.
* Each accepted bid cancels the previous inactivity Step and starts a fresh durable 30-day timer. The timer begins when Dex registers its wait; worker or server unavailability and scheduling can delay registration and execution. Inactivity closes the lot with `ending='inactivity_unsold'`, even if it had earlier bids. Seller closure records `ending='seller_closed'` and the note. No winner or payment rule was specified.
* Pages are newest first, up to 50. Pass `next_before` unchanged to get older bids. The exclusive sequence cursor avoids repeats when new bids arrive. Bids that age out of the retained 2,000 between page requests are no longer available.
* Invalid input is rejected synchronously with a reason. A completed or closing auction rejects later bids. A transport timeout or outage can leave an RPC's result unknown: do not blindly retry such a bid, because the Python SDK invocation API does not expose a caller request ID and the original may have committed. Lock-conflict retries are safe because Dex rejected those attempts. The returned sequence is the acknowledgement of acceptance.
* The bounded snapshot is rewritten on every accepted bid and the lock serializes one lot's writes. This prioritizes the required single acceptance order; measure throughput and state size for the expected workload. No latency or availability guarantee is implied under overload or service outages.
