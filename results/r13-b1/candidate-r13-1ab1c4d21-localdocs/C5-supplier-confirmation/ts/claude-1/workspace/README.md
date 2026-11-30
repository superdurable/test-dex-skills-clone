# Purchase-order supplier answer (Dex, TypeScript)

- `src/purchase-order-flow.ts` – `PurchaseOrderFlow` (Flow ID = PO number).
- `src/controller.ts` – minimal HTTP controller that also runs the Worker.
  Env: `DEX_FLOW_SERVICE_ADDRESS` (default 127.0.0.1:8801), `PORT` (3000), `DEX_TEST_SERVICES_URL`,
  optional `PO_ANSWER_DEADLINE_SECONDS` (default 172800 = 48h; for testing only).
- Run: `npm install && npm run build && npm run controller`.

Endpoints: `POST /purchase-orders {purchaseOrderNumber}`, `POST /purchase-orders/:po/{confirm|decline|cancel} {note}`,
`GET /purchase-orders/:po` (outcome `awaiting|confirmed|declined|cancelled`, note, cancelReason `buyer|supplier-timeout`,
fulfilmentNumber, fulfilmentStatus). Readable after the Flow closes.

Assumptions: one Wait races a 48h Timer, confirm, decline and buyer-cancel Channels; the first committed event decides,
and on a simultaneous check confirm outranks decline (cancel last). Answers after the decision return `accepted:false`
with the final outcome. Buyer cancel is also rejected once the order is confirmed (an answer already came).
Fulfilment hand-over failure after retries keeps outcome `confirmed` with fulfilmentStatus `failed`.
