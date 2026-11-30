# Purchase order supplier answer (Dex, Python, SDK 1.45.17)

- `purchase_orders/flow.py` – the process (`PurchaseOrderFlow`)
- `purchase_orders/controller.py` – start, confirm, decline, cancel, read state
- `purchase_orders/app.py` – Worker + Client wiring (`running_application`)
- `purchase_orders/services.py` – fixed-result stand-in for the fulfilment service

Run tests against a local server:

    dexcli dev -dex-port 18801 -web-port 18802 -open=false   # keep stdin open
    uv venv .venv && uv pip install --python .venv/bin/python -e '.[test]'
    DEX_SERVER_ADDRESS=127.0.0.1:18801 .venv/bin/python -m pytest
