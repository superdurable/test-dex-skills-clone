# Auction lot on Dex (Python, dex-python-sdk 1.45.17)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`
Run: `dexcli dev` (or any Dex server), then `python controller.py --address HOST:PORT worker`
and use `open | bid | close | status | bids | demo` (see `controller.py`). `demo` runs a Worker in-process.

Design: one Flow per lot (Flow ID = lot ID, no Flow timeout). `place_bid` / `close_auction` RPCs
validate and publish to one Channel without locks (concurrent bidders never conflict). Step `CollectBids`
is the only writer: it takes all pending events in order, appends bids to 50-bid chunks in an
AttributeMap, and races an inactivity Timer (30 days, restarted every loop). Ending (seller close or
timeout) sets `lot-state` and moves to `SealedLot`, which keeps the Flow open so the outcome stays
readable indefinitely. Only the newest 41 chunks are kept (2,000-2,050 bids).

Assumptions: amounts are floats in USD; a full Channel (1000 pending) refuses a publish, so the controller
retries with backoff; a bid published in the same instant as the end is counted in `late_after_end` and is not
a bid (the RPC cannot know); "unsold" = ended by inactivity; a seller close with bids is "closed_by_seller".
