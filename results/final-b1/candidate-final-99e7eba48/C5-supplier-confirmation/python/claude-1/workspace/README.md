# Purchase order supplier answer (Dex, Python)

- `purchase_order/flow.py` – `PurchaseOrderFlow`: one waiting step races confirm, decline, buyer cancel and a 48h Timer (priority in that order); first wins, later answers are rejected by the RPCs and never change the outcome. Confirmed -> fulfilment handoff; declined/cancelled -> closed.
- `purchase_order/services.py` – fake fulfilment service with a fixed result.
- `purchase_order/controller.py` – `PurchaseOrderController`: `place_purchase_order`, `confirm`, `decline`, `cancel`, `get_state` (outcome: awaiting/confirmed/declined/cancelled, note, decided_by, fulfilment reference), `expire_answer_deadline` (skips the real 48h Timer; test hook).
- Run: `dexcli dev` (keep stdin open), `python -m venv .venv && .venv/bin/pip install -e . pytest pytest-asyncio`, `.venv/bin/pytest`.
