# Auction lot (Dex, Python)

One `AuctionFlow` run = one lot (Flow ID `lot-<id>`).

- `auction/flow.py` – the process. `auction/app.py` – Worker/Client wiring and `AuctionService` (open, bid, end, read status, read bid pages).
- `controller.py` – starts the process and triggers/reads every action.

Run: `dexcli dev`, then `python -m venv .venv && .venv/bin/pip install -r requirements.txt && .venv/bin/python controller.py`.

Design
- `place_bid` validates (bidder present, amount > 0, ≤ 2 decimals) and refuses immediately with a reason; otherwise it publishes to one FIFO Channel. No locks, so concurrent bids never conflict. Accepted = durably queued.
- `end_lot` (seller, with note) goes through the same Channel, so ordering with bids is exact.
- `AwaitLotEvents` consumes up to 200 events per execution, numbers bids in acceptance order, appends them to a chunked AttributeMap (50 per chunk = one page; only the `current` chunk is loaded), deletes chunks wholly older than the newest 2,000, and loops, which restarts the 30-day Timer. Timer fired with no events → `EndLot` as unsold.
- `EndLot` completes only if the Channel is empty, else records the stragglers first. The Flow output (`LotOutcome`) is the durable "how it ended".
- Reads use Client Attribute reads only (newest first, 50/page, pages 0–39).

Assumptions
- Amount is a decimal string of US dollars with at most cents precision, stored as `"125.50"`.
- A bid accepted in the instant before the end is processed is still recorded (never lost); bids after the seller's end request are refused.
- Outcomes: `ended_by_seller` (with note) or `unsold_no_bids_for_30_days`; states open / ending / ended.
- No external services are needed, so none are stubbed. `expire_for_inactivity` fires the real 30-day Timer via the Client (test aid; duration unchanged).
- Verified locally with `dexcli dev`: concurrent bids, invalid refusals, end, unsold expiry, 2,600 bids keeping exactly the newest 2,000; `dexcli visualize` has no diagnostics. No automated test suite was added.
