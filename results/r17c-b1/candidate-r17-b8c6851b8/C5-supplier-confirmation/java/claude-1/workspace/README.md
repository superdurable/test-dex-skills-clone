# Purchase order supplier answer (Dex, Java)

Run: `mvn package`, then `mvn exec:java` (env: `DEX_SERVER_ADDRESS` default 127.0.0.1:8801, `DEX_TEST_SERVICES_URL` required, `PORT` default 8080, `PO_ANSWER_WINDOW_SECONDS` default 172800 = 48h).

- `POST /purchase-orders {"purchaseOrderNumber":"PO-1"}` start (idempotent)
- `POST /purchase-orders/{po}/confirm|decline|cancel {"note":"..."}` supplier answers / buyer cancel
- `GET /purchase-orders/{po}` -> `status` (AWAITING_ANSWER|CONFIRMED|DECLINED|CANCELLED), `final`, `reason`, `note`, `fulfilmentNumber`, `fulfilmentState`

Assumptions: Flow ID = PO number; first event wins via one Wait (confirm > decline > buyer cancel > 48h Timer on same-check ties); late answers return `IGNORED_FINAL_<outcome>`; an answer accepted just before the decision commits may still lose to a Timer that fired first; a failed fulfilment hand-over (after retries) leaves the PO CONFIRMED with `fulfilmentState=HANDOVER_FAILED`; the fulfilment service has no idempotency key, so a retry after a lost response could hand over twice.
