# Auction lot on Dex (Python)

- `auction/flow.py` – `AuctionLotFlow` (one Flow per lot), RPCs `place_bid`, `end_auction`.
- `auction/app.py` – Worker/Client wiring and the user actions/reads.
- `controller.py` – runs everything against a local server.

```
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
dexcli dev                       # note the printed Server address (default 127.0.0.1:8801)
.venv/bin/python controller.py 127.0.0.1:8801
.venv/bin/python controller.py 127.0.0.1:8801 --unsold-demo   # 5 s instead of 30 days
```

Behaviour: bids are validated in the RPC and published to a Channel (no locks, so
concurrent bids never conflict). One Step records them in accepted order into 50-bid
chunks, keeps the newest 2,000, and restarts the 30-day Timer after every batch. Ending
(seller note or 30 quiet days) first drains pending bids. No external services are used.
