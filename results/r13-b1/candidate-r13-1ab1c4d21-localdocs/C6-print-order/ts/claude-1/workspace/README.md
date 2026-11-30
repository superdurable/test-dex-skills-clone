# Photo print orders (Dex, TypeScript)
- `src/order-flow.ts`: `PrintOrderFlow` (Flow ID `order-<orderNumber>`).
- `src/main.ts`: controller `startApp()` -> `startOrder`, `getOrder` (status `rendering|ready|failed` + packing summary), `waitForOrder`. `npm start [orderNumber]` runs a demo.
- Env: `DEX_FLOW_SERVICE_ADDRESS` (default 127.0.0.1:8801), `DEX_TEST_SERVICES_URL`.
