# Auction

One `Auction` Flow owns one lot. The controller is a trusted application boundary; authentication and actor authorization are outside this minimal example. Amounts are integer US cents so rounding cannot change a bid. A successful bid RPC atomically appends to the durable, bounded bid list and advances the inactivity deadline. Its shared lock serializes bids, seller closure, and expiry; the controller retries lock conflicts. An accepted RPC response is returned only after commit. Each logical action must use a unique request ID, reused on retries, including retries after an uncertain network outcome.

The inactivity timer wakes on accepted bids or its deadline. Its Execute checks the latest deadline under the shared lock, so an old timer cannot end a lot after a newer bid. A seller close records the note and status before scheduling Flow completion. Accepted bids are already stored, so closing cannot discard a queue of bids. The list is bounded to 2,000 and uses sequence-based cursors, returning up to 50 newest-first. Concurrent new bids do not shift the cursor, although retention can remove older results between pages. The list is one bounded Attribute and is rewritten per bid; this favors simple atomicity over high sustained throughput. Dex's strict durable server storage and retention of closed runs are required; purging a run deletes its data.

No external services or UI are used. Run locally with Python 3.11+ and the released SDK:

```
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
mkdir -p definitions
PATH="$PWD/.venv/bin:$PATH" dexcli visualize auction.py --schema-version 2.0 --json --out definitions/auction
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
.venv/bin/python controller.py demo --server 127.0.0.1:8801
```

The controller exposes start, bid, close, and read methods for embedding, and a small demo CLI. Use a persistent worker process for an auction to react to timers and RPCs. No Flow timeout is set. The same Flow and Step names and state schema must remain compatible during upgrades. The 30-day deadline uses the worker's UTC wall clock; hosts must maintain synchronized clocks. The fixed `notify_bidder` function represents delivery only; the returned rejection reason is authoritative.
