# Auction lot (Dex, Python)

- `auction/lot_flow.py` – `AuctionLotFlow`, one Flow per lot (Flow ID `auction-lot-<lot_id>`).
- `controller.py` – starts Worker + Client; `open_lot`, `place_bid`, `end_auction`, `read_status`, `read_bids_page`; `python controller.py` runs a demo.

Run: `pip install -r requirements.txt`, `dexcli dev`, then `python controller.py`.

Design: `place_bid` validates and publishes to a Channel (acceptance, FIFO order, no lock, so concurrent bids never conflict). One Step records batches into a chunked AttributeMap (50 bids per chunk, 40 archived chunks kept, so at least the latest 2,000), then loops, which restarts the 30-day Timer. `end_auction` records the outcome (refusing later bids) and bids queued earlier are recorded before the Flow closes. Reads use `get_attributes` only, so they also work after the lot ends. Amounts are US dollars as floats. No external services are used.
