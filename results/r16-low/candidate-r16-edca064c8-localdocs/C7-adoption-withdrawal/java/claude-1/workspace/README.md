# Adoption applications on Dex (Java)

Build/run: `mvn compile`, then `DEX_SERVER_ADDRESS=host:8801 PORT=8080 DEX_TEST_SERVICES_URL=... mvn exec:java`.
SDK: `io.superdurable:dex-sdk:1.45.2` (pom.xml). Worker + Client + controller run in one process.

## Model
- `HomeVisitFlow` (Flow ID = visit number): books once (reference = flowId:runId), polls the visit service
  (1s doubling to 60s), ends pass / fail / cancelled / expired. RPC `cancelVisit` stops it by visit number
  (a cancel before booking means no booking is made). Ends itself at 21 days (cancels at the service, result `expired`).
- `AdoptionApplicationFlow` (Flow ID = application number, visit number `HV-<application>`): starts the visit as a
  top-level Flow, polls its run, records the result under the `application` lock. Pass -> AWAITING_DECISION;
  fail/expired/stopped -> DECLINED. RPCs `decideApplication` and `withdrawApplication` share that lock.
  Withdrawal stops the visit (cancel RPC, waits until the visit job has cancelled at the service) and records `stoppedVisitNumber`.

## Controller (JSON)
POST /applications · GET /applications/{n} · POST /applications/{n}/decision {decision: approve|decline, reason} ·
POST /applications/{n}/withdrawal · POST /visits · GET /visits/{v} · POST /visits/{v}/cancellation

## Assumptions
- "Same moment" = commit order under the lock; a withdrawal committed first always wins, and a withdrawal is accepted until the decision commits.
- A visit that ends cancelled, expired, or is closed from outside without a result declines the application.
- Stopping a visit must use `cancelVisit` (or `/visits/{v}/cancellation`); a raw Dex StopFlow runs no cleanup, so it cannot cancel at the visit service.
- Closed applications stay readable for Dex's run retention (7 days by default). Actions on a closed application answer `accepted:false` with the current state (decision rejected -> HTTP 409).
- A visit number already used by someone else's visit declines the application (`conflict`).
- Verified locally against `dexcli dev` and the provided services: pass, fail, withdraw during visit, withdraw after decision, direct visit + cancel. The 21-day expiry was not run end to end.
