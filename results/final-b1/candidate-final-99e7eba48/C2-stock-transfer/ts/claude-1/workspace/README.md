# Warehouse transfer (Dex, TypeScript)

- `src/transfer-flow.ts` – `WarehouseTransferFlow` (stock check → dispatch note → remove → arrival note → add; per-stage 1 h retry, then reversal retried up to 1 day).
- `src/warehouse.ts` – warehouse system interface and a fixed-result fake (stock 100).
- `src/controller.ts`, `src/main.ts` – controller + HTTP: `POST /transfers`, `GET /transfers/:id`.

Run: `dexcli dev`, then `npm run build && DEX_FLOW_SERVICE_ADDRESS=<printed server address> npm start`.
Graph: `dexcli visualize -language typescript src/transfer-flow.ts` (TypeScript 5.x is pinned; the analyzer fails on 7).
