# Purchase order flow (Dex, TypeScript)
Run: `npm install && npm run build`, start Dex (`dexcli dev`), then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... npm start` (PORT default 3000).
- POST /purchase-orders {purchaseOrderNumber}
- POST /purchase-orders/:n/confirm|decline|cancel {note}  (202 accepted, 409 too-late + final outcome)
- GET  /purchase-orders/:n  -> {outcome: pending|confirmed|declined|cancelled, note, fulfilmentNumber}
