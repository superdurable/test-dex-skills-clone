# Purchase order supplier confirmation (Dex, Java)

Build: `mvn package`. Run: `DEX_SERVER_ADDRESS=host:8801 DEX_TEST_SERVICES_URL=... PORT=8080 mvn -q exec:java`
(optional `PO_ANSWER_WINDOW_SECONDS`, default 172800 = 48h).

Flow `PurchaseOrderFlow` (Flow ID `purchase-order-<number>`): one Step waits with AnyOf on
confirmations, declines, buyer cancels and a 48h Timer. Declaration order makes a simultaneous
confirm+decline resolve to confirm. Confirmed -> `HandOverToFulfilment` (POST /fulfilment/purchase-orders);
declined/cancelled -> Flow completes. Outcome lives in Attributes, readable after close.

HTTP controller: `POST /purchase-orders {purchaseOrderNumber}`, `POST /purchase-orders/{n}/confirm|decline|cancel {note}`,
`GET /purchase-orders/{n}` (outcome AWAITING_ANSWER | CONFIRMED | DECLINED | CANCELLED, note, fulfilment info).

Assumptions: late answers are accepted by the API but never change the outcome (the response returns the final outcome
when already decided); buyer cancel competes like any other answer; if fulfilment hand-over fails after 8 attempts the PO
stays CONFIRMED with fulfilmentStatus HAND_OVER_FAILED.
