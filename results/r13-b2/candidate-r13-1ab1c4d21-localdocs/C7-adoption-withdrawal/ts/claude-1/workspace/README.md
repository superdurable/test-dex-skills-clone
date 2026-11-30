# Adoption applications on Dex (TypeScript)

- `src/applicationFlow.ts` – `AdoptionApplicationFlow` (Flow ID = application number): start visit → await visit → await counselor → approved/declined; RPCs `recordDecision`, `withdrawApplication`.
- `src/homeVisitFlow.ts` – `HomeVisitFlow` (Flow ID = visit number, top-level so the visit team / partners can start, look up, retry, stop it): book → poll → pass/fail; RPC `stopVisit`; 21-day Flow timeout handler cancels at the service.
- `src/visitService.ts` – HTTP client for the provided service (`DEX_TEST_SERVICES_URL`).
- `src/main.ts` – Worker + minimal HTTP controller.

Run: `npm i && npm run build && DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=8080 DEX_TEST_SERVICES_URL=... npm start`

Controller: `POST /applications`, `GET /applications/:n`, `POST /applications/:n/withdraw`, `POST /applications/:n/decision {"decision":"approve|decline"}`,
`POST /visits`, `GET /visits/:n`, `POST /visits/:n/stop`, `POST /visits/:n/retry`.

Assumptions: application's visit number is `adoption-<applicationNumber>`; a visit that ends cancelled / timed out / stopped by someone else declines the application;
`stoppedVisitNumber` is set only when the withdrawal actually cancelled a running visit; a decision submitted before a passed visit is rejected (409);
retrying a visit starts a new run of the same visit number (new booking reference per run); withdrawal RPC retries briefly on lock conflict.
Not verified live: the 21-day timeout handler (cannot wait that long).
