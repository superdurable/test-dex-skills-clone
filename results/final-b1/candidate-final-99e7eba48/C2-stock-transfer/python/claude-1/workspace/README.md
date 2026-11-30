# Stock transfer (Dex, Python)

- `transfers/flow.py` – `StockTransferFlow`: CheckSourceStock → WriteDispatchNote → RemoveFromSource → WriteArrivalNote → AddToDestination. Each stage retries up to 1 hour; on exhaustion `ReverseTransfer` undoes everything (retries up to 1 day, then `AbandonReversal` records `reversal=incomplete`).
- `transfers/warehouse.py` – fixed-result stubs for the warehouse system.
- `transfers/controller.py` – `start_transfer` (the only user action), `get_transfer_state`, `wait_until_finished`.
- `main.py` demo (success + refusal); `failure_demo.py` demo of reversal (shortens the 1 h window for the demo only).

Run: `dexcli dev` in one shell, then `.venv/bin/python main.py` (uv venv, `pip install -r requirements.txt`).
State (Attributes): `transfer-status` = in_progress | completed | refused | failed, plus stage, reason, reversal.

Assumptions
- Every warehouse call carries a stable reference (`<transfer_id>/<operation>`); reversal calls have their own reference plus the original's, and reversing something never applied is a no-op. That makes reversing the stage that timed out safe. All four stages are always reversed, newest first.
- Invalid requests (quantity <= 0, same source and destination) are refused.
- Stock check failing for 1 hour ends as failed (nothing to undo). The stock check and the apply are not atomic across concurrent transfers; the warehouse's own remove is the final guard.
- Starting the same transfer id again is the same transfer (idempotent start).
- Verified: `dexcli visualize` clean, success and refusal on `dexcli dev`, reversal via the shortened demo. The real 1 h / 1 day waits were not run.
