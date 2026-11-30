# Purchase order supplier answer (Dex, Java)

`PurchaseOrderFlow` (Flow ID = PO number): waits on supplier confirm / decline / buyer cancel / 48h timer.
First decides; later input is rejected (`accepted:false` + final outcome). Confirm beats decline/cancel on a tie
(Channel declaration order; a reply admitted before the deadline's commit also beats the deadline).
Confirmed → `POST $DEX_TEST_SERVICES_URL/fulfilment/purchase-orders` (retried, then recorded as HANDOFF_FAILED).

Run: `mvn -q compile exec:java` with `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`,
`PORT` (8080), `PO_ANSWER_TIMEOUT_SECONDS` (172800).

- `POST /purchase-orders {"purchaseOrderNumber":"PO-1"}`
- `POST /purchase-orders/PO-1/{confirm|decline|cancel} {"note":"..."}`
- `GET /purchase-orders/PO-1` → status AWAITING_SUPPLIER | CONFIRMED | DECLINED | CANCELLED (+cancelReason TIMEOUT|BUYER, fulfilmentNumber)
