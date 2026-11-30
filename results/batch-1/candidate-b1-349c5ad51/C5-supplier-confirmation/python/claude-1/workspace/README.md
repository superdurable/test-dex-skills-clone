# Supplier purchase order (Dex, Python)

- `purchase_order/flow.py`: `SupplierPurchaseOrderFlow`. One waiting step races confirm, decline,
  buyer cancel and a 48 h Timer; the first wins (confirmation beats a tie). Confirmed orders go to
  the (stubbed) `FulfilmentService`. Outcome is in the `status` attribute, readable after close.
- `purchase_order/controller.py`: CLI controller (`worker`, `start`, `confirm`, `decline`, `cancel`, `status`).

    uv venv .venv && uv pip install -r requirements.txt
    dexcli visualize purchase_order/flow.py --json --out fdg.json --lint app --python .venv/bin/python
    dexcli dev        # then: export DEX_SERVER_ADDRESS=127.0.0.1:8801 PYTHONPATH=.
    python -m purchase_order.controller worker &
    python -m purchase_order.controller start po-1 && python -m purchase_order.controller confirm po-1 --note ok
    python -m purchase_order.controller status po-1
