# Refill reminders (Dex, Python)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt` (dex-python-sdk 1.45.17).
Run: `dexcli dev` (gRPC 8801), then `DEX_SERVER_ADDRESS=127.0.0.1:8801 .venv/bin/python controller.py serve --port 8080`.
Controller: see docstring in `controller.py` (HTTP or CLI: start / refill / stop / state).
Flow: `refill_reminder_flow.py` — one Flow per prescription, Flow ID = prescription ID.
