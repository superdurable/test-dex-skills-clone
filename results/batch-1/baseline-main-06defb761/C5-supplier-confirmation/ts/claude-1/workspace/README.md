# Purchase order supplier answer (Dex, TypeScript)

- `src/purchase-order-flow.ts` – `PurchaseOrderFlow`: one Flow per purchase order. `AwaitSupplierAnswer` waits for a confirmation, a decline, a buyer cancellation or a 48 hour Timer. The first one decides and the outcome is stored once. A confirmation beats a decline when both are ready together. `HandOffToFulfilment` runs only after a confirmation.
- `src/controller.ts` – minimal controller: `placePurchaseOrder`, `confirmPurchaseOrder`, `declinePurchaseOrder`, `cancelPurchaseOrder`, `getPurchaseOrderState`. Fulfilment is a fixed-result function.
- `test/` – integration tests against a real Dex Server.

Run: `npm install && npm run build`, then `dexcli dev` and `DEX_FLOW_SERVICE_ADDRESS=<printed address> npm test`.
