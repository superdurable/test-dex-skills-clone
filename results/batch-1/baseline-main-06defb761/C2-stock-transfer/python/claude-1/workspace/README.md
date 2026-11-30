# Warehouse transfers on Dex (Python, dex-python-sdk 1.45.17)

- `transfers/flow.py` – the process (`WarehouseTransferFlow`).
- `transfers/warehouse.py` – warehouse boundary; `FixedWarehouseService` returns fixed results.
- `transfers/controller.py` – `start_transfer` (the only user action) and `get_transfer_state`.
- `transfers/app.py` – wiring; `python -m transfers.app [server-address]` runs a demo.
- `tests/` – integration tests against a real server: `dexcli dev -dex-port 18801 -web-port 18802`, then `pytest`.

Setup: `python3 -m venv .venv && .venv/bin/pip install -e . pytest pytest-asyncio`.

Status for staff: `in_progress | completed | refused | failed`, plus detail and completed stages.
Flow ID is `transfer-<transfer_id>`; repeating a start with the same ID is one transfer.

Assumption: the warehouse offers `reverse_operation(original_reference, reference)`. It undoes the
original if applied, and ensures an unapplied original never applies later. A stage that ran out of
retries is also reversed, since a timeout may hide an applied change.
