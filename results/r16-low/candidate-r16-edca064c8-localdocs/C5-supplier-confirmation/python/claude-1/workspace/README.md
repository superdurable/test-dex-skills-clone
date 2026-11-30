# Purchase order supplier answer (Dex, Python)

- `po/flow.py` – `PurchaseOrderFlow` (Flow ID `purchase-order-<PO number>`), RPCs confirm/decline/cancel.
- `po/app.py` – Worker: `python -m po.app` (env `DEX_SERVER_ADDRESS`, default 127.0.0.1:8801; `DEX_TEST_SERVICES_URL` for fulfilment).
- `po/controller.py` – `PurchaseOrderController` + CLI: `python -m po.controller start|confirm|decline|cancel|state|wait|skip-timer PO [note]`.
- `tests/test_flow.py` – real-server tests (`DEX_SERVER_ADDRESS=... pytest`).

Install: `pip install .` (or `.[test]`).

## Assumptions
- First answer wins. The answer window closes when the deciding Step runs; answers admitted before that are ranked confirm > decline > buyer cancel. Truly simultaneous answers are decided by Server commit order, so a decline that commits first is not overtaken by a confirm that arrives after the decision.
- Late answers are not errors: the RPC returns `accepted=False` plus the final outcome. A lock conflict is retried by the controller with backoff.
- Buyer cancel and the 48h timeout both end as `CANCELLED` (reason `BUYER_CANCELLED` / `NO_ANSWER_IN_48H`).
- The 48h limit is a Timer in the single waiting Step (needs a Worker to close). No Flow timeout is set.
- Confirmed orders show outcome `CONFIRMED` at once; `fulfilment_status` goes PENDING → HANDED_OVER (with FUL number) or FAILED after retries. The PO number is the fulfilment key.
- State is readable after close via Client attribute reads (default 7-day retention of closed runs).
