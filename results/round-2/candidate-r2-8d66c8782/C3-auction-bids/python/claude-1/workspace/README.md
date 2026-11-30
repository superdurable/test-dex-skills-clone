# Auction lot (Dex, Python)

- `auction/flow.py`: `AuctionLotFlow`, one Flow per lot (Flow ID = lot ID).
  `place_bid` validates, then publishes to a Channel with no locks, so concurrent bids never collide.
  `AwaitActivity` races bids, the seller's close and a fresh 30-day Timer. It appends bids to a chunked
  AttributeMap (50 per chunk, 40 archived chunks kept, so at least 2,000 recent bids).
  `EndLot` records bids still queued, sets the result, and completes only when no bid is queued.
- `auction/app.py`: Registry, Worker and Client wiring.
- `auction/controller.py`: `open_lot`, `place_bid`, `close_lot`, `get_status`, `get_bids_page`.
- `demo.py`: runs everything against `dexcli dev` (`uv run python demo.py 127.0.0.1:8805`).

There are no external services, so nothing needed stubbing.
