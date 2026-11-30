# Adoption applications on Dex (TypeScript)

- `npm install && npm run build`
- Needs a Dex server (`DEX_FLOW_SERVICE_ADDRESS`, default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`.
- `PORT=3000 npm start` runs the Worker and the controller.

Routes: POST /applications, GET /applications/:n, POST /applications/:n/decision {approve}, POST /applications/:n/withdrawal,
POST /visits (direct start), GET /visits/:visitNumber, POST /visits/:visitNumber/stop.

Design
- `HomeVisitFlow` (Flow ID = visit number, top-level): books with reference `<visit>:<runId>`, polls with backoff, reports to
  the application, `stopVisit` RPC cancels at the service, 21-day Flow timeout with handler (cancels at the service, outcome `timed_out`).
- `AdoptionApplicationFlow` (Flow ID = `application-<n>`): starts/claims the visit, reconciles from the visit run every 5 min
  as fallback to its report. `recordVisitResult`, `decide`, `withdraw` RPCs share one lock on `stage`, so the first commit wins
  and a withdrawal that commits first beats a result or decision.

Assumptions: visit number defaults to `visit-<applicationNumber>`; a timed-out, cancelled or failed visit declines the application;
the application Flow stays open after its decision so state stays readable (late withdrawals change nothing).
