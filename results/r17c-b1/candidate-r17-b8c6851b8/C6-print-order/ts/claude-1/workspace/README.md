# Print order rendering (Dex, TypeScript)
- `src/order-flow.ts`: `PrintOrderFlow` (Flow ID `order-<orderNumber>`).
- `src/main.ts`: worker + HTTP controller. `npm run build && npm start`.
  Env: `DEX_FLOW_SERVICE_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`, `PORT` (3000).
- `POST /orders` `{orderNumber, photos:[{photoId,printSize,paperType}]}` starts an order (idempotent per order number).
- `GET /orders/<n>` -> `{status: rendering|ready|failed, packingSummary}`.
