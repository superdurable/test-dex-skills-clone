# Purchase order supplier answer (Dex, TypeScript)
- `npm install && DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=<url> npm start` (PORT default 3000).
- `POST /purchase-orders {"purchaseOrderNumber"}`; `POST /purchase-orders/:n/{confirm|decline|cancel} {"note"}`; `GET /purchase-orders/:n` -> outcome (pending|confirmed|declined|cancelled), note, fulfilmentNumber.
Assumptions: PO number = Flow ID; buyer cancel vs simultaneous supplier answer: confirm > decline > buyer cancel; the 48h Timer outranks all if already fired; late answers get 200 with the final outcome and change nothing; a confirmed PO reads "confirmed" at once and gets its fulfilment number after hand-over (retried by Dex until it succeeds). `PO_ANSWER_WINDOW_MS` overrides 48h for testing only.
