# Ambulance dispatch (Dex, TypeScript)

- `src/incident-flow.ts` – `IncidentFlow` (one Flow per incident, Flow ID `incident-<number>`).
- `src/controller.ts` – `reportIncident` (start) and `getState` (location, provider, dispatched crews).
- `src/main.ts` – HTTP wrapper: `POST /incidents {incidentNumber,address}`, `GET /incidents/:n`.
- `src/demo.ts` – start one incident and print its state.

Run: `npm install`, set `DEX_FLOW_SERVICE_ADDRESS` (Dex gRPC, default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`, then `npm start`.

Design: three lookup Steps race; the first to commit cancels its siblings (closing their HTTP requests). A provider whose retries (4 attempts / 15 min) run out is given up on; if all three give up the Flow fails. Five crew-request Steps run in parallel and publish to a Channel; `AwaitCrews` consumes exactly the first two, cancels the remaining requests, and starts two dispatch Steps. Dispatch uses reference `<incident>:<station>:<crew>`, so retries after a 504 are deduplicated.
