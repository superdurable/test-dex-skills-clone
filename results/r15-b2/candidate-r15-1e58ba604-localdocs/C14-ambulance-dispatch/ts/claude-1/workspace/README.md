# Ambulance dispatch on Dex (TypeScript)

SDK `@superdurable/dex` 1.45.16. One `IncidentFlow` per incident (Flow ID = incident number).

Process: three parallel provider lookups (own Step each, own retries/give-up) → first location wins, other lookups cancelled
(abort closes the HTTP request) → nearest 5 stations → 5 parallel crew requests → at the 2nd answer the other requests
are cancelled (withdrawn) and both crews dispatched, each with reference `<incident>:<crewId>` so repeats/504s never double-dispatch.

Run: `npm run build`, then `DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> PORT=8080 DEX_TEST_SERVICES_URL=... npm start`.
Controller (`src/controller.ts`): `POST /incidents {incidentNumber,address}` (idempotent), `GET /incidents/:number`
(location, finding provider, providers given up, crews answered/selected/dispatched with dispatch numbers).

Assumptions: a provider is given up after 4 attempts; all 3 given up → Flow fails (`LOCATION_FAILED`); a station is given up
after 3 attempts; if fewer than 2 stations answer once all resolved, the available crew(s) are dispatched, none → `NO_CREW`;
a crew whose dispatch keeps failing is reported in `dispatchFailures`. `dexcli visualize` did not finish in this environment (not verified).
