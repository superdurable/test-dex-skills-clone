# Adoption applications on Dex (Java)

Two top-level Flows (Dex SDK `io.superdurable:dex-sdk:1.45.2`):

- `AdoptionApplicationFlow`: Flow ID = application number. Start home visit -> await visit result -> counselor decision; `WithdrawApplication` closes as withdrawn.
- `HomeVisitFlow`: Flow ID = visit number. Own job: looked up, stopped by number, startable directly (partner shelters). Asks `VisitService`, reports to its application, ends itself after 21 days (Flow timeout).

Statuses: `AWAITING_VISIT`, `AWAITING_COUNSELOR`, `APPROVED`, `DECLINED`, `WITHDRAWN`.
Staff read `GET /applications/{n}` (status, `visitNumber`, `stoppedVisitNumber`, ...) and `GET /visits/{n}`.

Run: start `dexcli dev`, then `DEX_SERVER=127.0.0.1:<dex port> mvn -q compile exec:java -Dexec.mainClass=shelter.adoption.Main`.
Smoke test (real server): `SmokeTest <host:port>` from `src/test`.
External visit service is stubbed (`VisitService.fixed()` -> always PASSED).
