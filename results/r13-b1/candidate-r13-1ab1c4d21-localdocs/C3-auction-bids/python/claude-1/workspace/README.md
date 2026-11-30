# Auction lot on Dex (Python, dex-python-sdk 1.45.17)

- `auction/flow.py` – `AuctionLotFlow` (Flow ID = lot ID), RPCs `place_bid`, `end_auction`, `get_bids_page`.
- `auction/controller.py` – `AuctionController`: starts Worker+Client, `open_lot`, `place_bid`, `end_auction`, `get_state`, `get_bids`.
- `demo.py`, `test_retention.py` – run against `dexcli dev` (`DEX_ADDRESS`, default 127.0.0.1:48801).

Setup: `python3 -m venv .venv && .venv/bin/pip install dex-python-sdk`.

Design: `place_bid` validates and publishes to a Channel with no lock, so concurrent bids never conflict.
One Step (`Collect`) drains the Channel FIFO, numbers bids and appends them to 50-bid chunks in an AttributeMap;
chunks older than the newest 2,000 bids are deleted. `Collect` waits on bids, seller close, or a fresh 30-day Timer
each pass. On end (seller or 30 idle days) the lot is marked ended, `Drain` records bids already accepted, and the
Flow completes (`ForceCompleteIfChannelsEmpty`). Status/how it ended: `get_state` (Attribute read, no Worker).

Assumptions: amounts are float USD; the 30-day idle end is always "unsold" (even if earlier bids exist);
lot data stays readable only while the Server retains the closed run (7 days default; `get_bids` needs a Worker);
under a burst above 1000 pending bids the controller backs off and retries rather than refusing;
the first (newest) page holds the 50 newest bids.
