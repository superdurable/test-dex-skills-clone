# Purchase order confirmation (Dex, Python)

- `po_flow/flow.py` – `PurchaseOrderFlow` (Flow ID `purchase-order-<PO number>`).
- `po_flow/controller.py` – `Controller`: `place`, `confirm`, `decline`, `cancel`, `state`.
- `python -m po_flow` demo, `python -m po_flow.smoke` scenario check.

Install: `pip install .`; set `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`.

Assumptions: the first decision wins (answer, buyer cancel, or the 48h Timer); a confirm beats a
decline that is pending in the same check; late answers return `accepted: false` with the final
status; `state()` reads status/note/decided_by (`supplier|buyer|timeout`)/fulfilment_number.
Status `confirmed` is shown as soon as it is decided; `fulfilment_number` fills in after hand-over
(retried by Dex until the fulfilment service accepts).
