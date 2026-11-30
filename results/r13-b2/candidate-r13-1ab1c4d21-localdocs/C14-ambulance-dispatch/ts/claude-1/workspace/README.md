# Incident dispatch (Dex, TypeScript)

- `src/flow.ts` – `IncidentDispatchFlow` (one Flow per incident, Flow ID `incident-<number>`).
- `src/controller.ts` – starts Worker+Client; `reportIncident`, `getIncident`.
- `src/main.ts` – HTTP wrapper: `POST /incidents {incidentNumber,address}`, `GET /incidents/<number>`.

Run: `DEX_TEST_SERVICES_URL=... DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:<port> npx tsx src/main.ts` (PORT sets the HTTP port, default 3000).

Assumptions: a provider is given up on after 4 failed attempts; if all three give up the Flow fails (status `location-failed`).
Crew requests retry indefinitely on errors. Dispatch references are `dispatch-<incident>-<crewId>`; both dispatches
run in one Step and are retried together, safely, because of the references.
