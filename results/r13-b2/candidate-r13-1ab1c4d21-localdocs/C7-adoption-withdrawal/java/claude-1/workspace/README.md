# Adoption applications on Dex (Java)

Dex SDK `io.superdurable:dex-sdk:1.45.2`, Java 21+. Two top-level Flows, one Worker, a minimal HTTP controller (no UI).

- `AdoptionApplicationFlow` (Flow ID = application number): HOME_VISIT -> AWAITING_DECISION -> APPROVED | DECLINED, or WITHDRAWN.
  RPCs `reportVisitResult`, `decide`, `withdraw` and the waiting Step share a lock on the `status` Attribute, so a withdrawal that commits first beats a visit result or decision, and one after a decision changes nothing.
- `HomeVisitFlow` (Flow ID = visit number): books at the visit service (reference = visit number + run ID), polls with growing Timers (2s .. 10min), reports to the owning application. RPC `stopVisit` cancels the booking. Flow timeout 21 days with a handler that cancels the booking and ends the visit as `expired`. Partners start it directly via `POST /visits`.
- The application starts its visit as a top-level Flow `HV-<applicationNumber>` (next free `-2`, `-3`... if a partner already runs that number).

Build/run: `mvn compile`, then `DEX_ADDRESS=host:port DEX_TEST_SERVICES_URL=... PORT=8080 java -cp target/classes:$(cat cp.txt) shelter.App`
(`mvn dependency:build-classpath -Dmdep.outputFile=cp.txt`). FDG: `dexcli visualize src/main/java/shelter/<Flow>.java --json --out <dir>/<Flow>`.

API: `POST /applications`, `GET /applications/{no}`, `POST /applications/{no}/decision` `{approve,counselor,note}`,
`POST /applications/{no}/withdrawal` `{reason}`, `POST /visits`, `GET /visits/{no}`, `POST /visits/{no}/stop`.
