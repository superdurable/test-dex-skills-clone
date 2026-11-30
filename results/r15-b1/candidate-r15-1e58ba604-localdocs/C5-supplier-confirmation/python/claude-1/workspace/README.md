# Purchase order supplier answer (Dex, Python)

- `po_app/purchase_order_flow.py` – `PurchaseOrderFlow` (Flow ID = PO number). One waiting step races
  confirm / decline / buyer-cancel channels and a 48h Timer; first to commit decides. Confirmed POs go to
  `HandOffToFulfilment` (POST `$DEX_TEST_SERVICES_URL/fulfilment/purchase-orders`).
- `worker.py` – worker process. `controller.py` – start, confirm, decline, cancel, state, outcome, expire (skips the 48h timer, for tests).
- Run: `pip install -r requirements.txt`; `dexcli dev` (note its server address);
  `DEX_SERVER_ADDRESS=host:port python worker.py`; `DEX_SERVER_ADDRESS=host:port python controller.py start PO-1`.

Assumptions: a confirmation ready in the same moment as a decline/cancel wins (timer beats all; a timeout-first
close is never overturned). Outcome is the `status` attribute (`awaiting_answer|confirmed|declined|cancelled`) plus `reason`
(`supplier_timeout` vs `buyer_cancelled`); readable after close. A late answer returns `too_late`. A "confirmed" outcome is
final at confirmation; `fulfilment_number` fills in once the hand-off succeeds (retried up to 4h).
