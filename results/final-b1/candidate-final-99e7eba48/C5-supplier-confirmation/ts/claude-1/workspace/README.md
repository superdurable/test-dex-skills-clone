# Purchase order supplier answer (Dex, TypeScript)

- `src/purchase-order-flow.ts` – `PurchaseOrderFlow` (the process)
- `src/controller.ts` – `PurchaseOrderController`: place, confirm, decline, cancel, read state
- `src/external.ts` – fulfilment stub with a fixed result
- `test/` – integration tests against a local server

Run: `dexcli dev --open=false`, then `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npm test`.
