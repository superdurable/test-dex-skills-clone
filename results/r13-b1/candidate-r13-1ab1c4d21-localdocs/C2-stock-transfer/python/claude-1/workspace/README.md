# Warehouse transfers on Dex (Python)

- `warehouse_transfer/flow.py` – `TransferFlow` (Flow ID = transfer ID): CheckStock → dispatch note → remove units → arrival note → add units.
  Each stage retries up to 1 h; on exhaustion `Compensate` reverses all four stages (last to first, 1-day retry) and marks `failed`.
  If reversal also exhausts, `ReversalIncomplete` marks `failed` (stage `reversal-incomplete`).
- `warehouse_transfer/warehouse_api.py` – HTTP client for the provided warehouse service (`DEX_TEST_SERVICES_URL`).
- `warehouse_transfer/controller.py` – starts the Worker + a JSON API:
  `POST /transfers` (product, source, destination, quantity, note?, transfer_id?) and `GET /transfers/<id>` → status `in_progress|completed|refused|failed`.

Run: `pip install -r requirements.txt`; start `dexcli dev` (own ports/state dir);
`DEX_ADDRESS=127.0.0.1:<dex-port> PORT=8080 python -m warehouse_transfer.controller`.
Test-only env: `STAGE_RETRY_SECONDS`, `REVERSAL_RETRY_SECONDS` shorten the windows (defaults 3600 / 86400).

Assumptions: every operation reference is `<transfer_id>:<stage>` (reversals `<transfer_id>:reverse:<stage>`), so repeats apply once.
Compensation reverses all four stages because a timed-out call may have applied (reversing an unapplied one is a no-op).
Quantity ≤ 0 or source = destination is refused. Start is idempotent per transfer ID; a reused ID returns the existing transfer.
The stock-check read is also retried for 1 h; if it never succeeds the transfer is marked failed with nothing changed.
Verified locally: success, refusal, timeout-after-apply, and failure → reversal (with reversal timeouts). The real 1-hour/1-day waits were only tested with shortened windows. `dexcli visualize` was not run.
