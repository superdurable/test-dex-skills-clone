# Auction lot (Dex, Python)

- `auction/flow.py` – `AuctionLotFlow`: one Flow per lot (Flow ID = lot ID).
- `auction/service.py` – application boundary (bid, end, read status, read bid pages).
- `auction/app.py` – Worker + Client wiring. `controller.py` – drives every action.

Run: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`, start `dexcli dev`, then
`.venv/bin/python controller.py 127.0.0.1:8801` (use the address `dexcli dev` prints).
