# Stock transfer (Dex, Python)

- `stock_transfer/transfer_flow.py` – `StockTransferFlow`, one run per transfer (Flow ID = transfer ID).
- `stock_transfer/transfer_ops.py` – the four stage operations and their reversals; references are `transfer:<id>:<stage>[:reverse]`.
- `stock_transfer/warehouse_system.py` – warehouse boundary + fake with fixed results (100 units in stock).
- `stock_transfer/controller.py` – `worker`, `start`, `status`, `wait`.
- `tests/verify.py` – real-server checks against an isolated `dexcli dev`.

Run: `dexcli dev`, then with its Server address
`PYTHONPATH=. .venv/bin/python -m stock_transfer.controller worker --server ADDR`, and in another shell `start --id T-1 --product P --quantity 5 --source A --destination B --note hi`, `status --id T-1`.

Status: `IN_PROGRESS`, `COMPLETED`, `REFUSED`, `FAILED` (`reversal` = REVERSING / REVERSED / REVERSAL_INCOMPLETE).
