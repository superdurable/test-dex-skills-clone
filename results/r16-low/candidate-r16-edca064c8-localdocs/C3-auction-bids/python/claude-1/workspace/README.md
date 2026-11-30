# Lot auction on Dex

- `auction/flow.py` – `LotAuctionFlow` (Flow ID = lot id). `place_bid` / `end_auction` RPCs publish to one FIFO Channel (no locks, so concurrent bidders are never refused); one Step records events in order, keeps the newest 2000 bids, and loops with a fresh 30-day Timer.
- `auction/controller.py` – `AuctionController`: `start`, `open_lot`, `place_bid`, `end_auction`, `get_lot`, `get_bids(page)` (newest first, 50/page), `stop`.
- `smoke_test.py <server-address>` – exercise against a running `dexcli dev`.

Install: `pip install -e .` (declares `dex-python-sdk==1.45.17`).

Assumptions
- Amounts are decimal strings/numbers in USD, any precision, stored as normalized decimal strings.
- Refusals (invalid bid, auction ended) come back as a `BidReceipt(accepted=False, reason=...)`.
- Ended lots keep their Flow open (no completion) so state and the last 2000 bids stay readable beyond run retention. Bids arriving in the tiny window around the end may be left unrecorded; the receipt told them "accepted" only if the lot looked open.
- The channel holds 1000 pending bids; the controller retries with backoff if it is ever full.
- The 30-day inactivity path was not run end to end (needs 30 days); the code path is by inspection.
