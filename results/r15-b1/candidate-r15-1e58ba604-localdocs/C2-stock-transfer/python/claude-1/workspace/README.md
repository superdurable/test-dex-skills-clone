# Warehouse stock transfer (Dex, Python)

- `transfers/flow.py` – `StockTransferFlow`, one Flow per transfer (Flow ID `transfer-<id>`).
- `transfers/warehouse.py` – HTTP client for the provided warehouse system (`DEX_TEST_SERVICES_URL`).
- `controller.py` – `worker`, `start`, `status`, `wait` (see its docstring).

Setup: `uv venv .venv && uv pip install --python .venv -r requirements.txt`.
Run: `dexcli dev` (own port), `DEX_SERVER_ADDRESS=localhost:<port> .venv/bin/python controller.py worker`,
then `controller.py start ...` / `status ID`.

Status shown to staff: `in_progress`, `completed`, `refused`, `failed` (plus `stage` and `detail`).

Assumptions
- Stock check happens in the first Step; quantity <= 0 or source == destination is also refused.
- Each stage retries for 1 hour (backoff 1s doubling to 100s); the stock check likewise. If the check never answers
  the transfer is marked failed (nothing changed). If a stage fails, all four stages are reversed newest-first with
  their own idempotent references (a timed-out stage may have been applied; reversing an unapplied one is a no-op),
  retried for up to 1 day, then marked failed. If reversal still fails after a day: status `failed`, stage
  `reversal_incomplete` for manual repair.
- Status `failed` is set only after reversal ends; while reversing, status stays `in_progress` with stage `reversing`.
- Starting the same transfer id twice is one transfer. Env `STAGE_RETRY_SECONDS` / `REVERSAL_RETRY_SECONDS`
  shorten the limits for testing only.
