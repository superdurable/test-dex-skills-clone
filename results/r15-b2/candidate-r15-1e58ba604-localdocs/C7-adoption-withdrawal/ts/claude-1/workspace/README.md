# Adoption applications on Dex (TypeScript)

Two top-level Flows, one Worker, one JSON controller (no UI).

- `HomeVisitFlow` (`src/home-visit-flow.ts`): the home-visit job. Flow ID = visit number. Books the visit with the
  provided visit service (reference = `visitNumber:runId`, so retries book once and a retried run books again),
  polls with growing delays, ends with `pass`/`fail`. `stopVisit` RPC cancels at the service so no visitor is sent.
  It ends itself after 21 days (in-flow deadline, plus a Handler-policy Flow timeout as backstop) with `timed_out`.
  Started by the application or directly by partners (`POST /visits`); ID reuse = allow if no running (= retry).
- `ApplicationFlow` (`src/application-flow.ts`): Flow ID = application number. Starts the visit job under
  `visit-<applicationNumber>`, learns its outcome from the child run's status (by Run ID), then waits for the
  counselor. `withdraw` and `decide` RPCs share a lock on the `stage` attribute; every visit/decision commit goes
  through that lock, and withdrawal is ranked first in each wait, so a withdrawal wins ties.
- Controller (`src/controller.ts`), endpoints:
  `POST /applications`, `GET /applications/:n`, `POST /applications/:n/withdraw`, `POST /applications/:n/decision`
  (`{"decision":"approve"|"decline"}`), `POST /visits`, `GET /visits/:v`, `POST /visits/:v/stop`.
  State includes `state`, `visitResult`, and `stoppedVisitNumber` after a withdrawal that stopped a running visit.

## Run
```
npm install && npm run build   # tsc -> dist
dexcli dev -open=false -dex-port 41871 -web-port 41872 -zd-data-dir .local/dex-state
DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=127.0.0.1:41871 PORT=8080 node dist/main.js
```
Env knobs: `VISIT_MAX_MS` (default 21 days), `VISIT_POLL_*_MS`, `APP_POLL_*_MS`.

## Assumptions
- A visit that is cancelled by the visit team, times out, or whose run closes abnormally declines the application.
- "Same moment" = Server commit order under the `stage` lock; the controller retries lock conflicts.
- `stoppedVisitNumber` is set only when a still-running visit was actually stopped (not when the visit had already finished).
- Withdrawing a closed (decided/declined) application changes nothing and answers `outcome: "closed"`.
