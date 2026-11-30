# Visa application process (Dex, TypeScript)

- `src/visa-flow.ts` – `VisaApplicationFlow` (Submit → CheckSecurity poll loop → AwaitPickupSlot; `handleTimeout` = 14-day expiry).
- `src/controller.ts` – minimal controller: `start`, `selectPickupSlot`, `getState`, plus HTTP (`POST /applications`, `POST /applications/:n/pickup-slot`, `GET /applications/:n`, `GET /applications/:n/events` SSE).
- Run: `DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... PORT=8080 npm start`.

Assumptions: portal polled with backoff (30s doubling to 15 min); the 3-day overdue limit is counted from Dex Timer durations;
the 14-day limit is the Flow timeout (Handler policy) – it withdraws the case, notifies the traveler, status "expired".
Pickup-slot RPC is rejected before approval and after completion. Notifications have no idempotency key, so a retried step may notify twice.
`VISA_FLOW_LIMIT_MS` overrides the 14-day limit for testing only. Refused check notifies nobody.
