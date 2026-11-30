# Adoption applications on Dex (Java)

Flows: `AdoptionApplicationFlow` (Flow ID `application-<n>`) and `HomeVisitFlow` (Flow ID = visit number,
`visit-<n>` for applications; partners use their own). `Main` runs the Worker and a small HTTP controller.

Run: `mvn -q compile && java -cp target/classes:$(mvn -q dependency:build-classpath -Dmdep.outputFile=/dev/stdout) shelter.Main`
(or `mvn exec:java`). Env: `DEX_SERVER_ADDRESS` (127.0.0.1:8801), `DEX_TEST_SERVICES_URL` (required),
`HTTP_PORT` (8080), `VISIT_LIMIT_SECONDS` (21 days), `RECONCILE_SECONDS` (900).

Endpoints: POST /applications; GET /applications/{n}; POST /applications/{n}/decision {"decision":"approve|decline"};
POST /applications/{n}/withdrawal; POST /visits; GET /visits/{n}; POST /visits/{n}/stop.

Design / assumptions
- Visit booking reference = flowId:runId (stable over retries; a reopened visit is a new run and books again).
- Visit job polls with growing delay (1s, 5s, 10s ... max 1h); a 21-day Flow timeout (handler) cancels the booking and ends it `timed_out`.
  Every starter must set that timeout; `HomeVisitFlow.start` does. Direct starts that bypass it are not covered.
- Stop = `stopVisit` RPC (cancels booking at the service, ends the job). A raw StopFlow would not cancel the booking;
  the withdrawal also cancels at the service directly.
- Withdrawal, decision and visit-result recording share one lock. A decision that was accepted but not yet applied loses
  to a withdrawal; after it is applied (APPROVED/DECLINED) a withdrawal changes nothing. Locked RPCs may answer busy; the controller retries briefly.
- A visit that is stopped/timed out/closed without pass or fail declines the application ("home visit ended without a pass").
- After withdrawal, `stoppedVisitNumber` is set if the visit was still going, `visitStopConfirmed` once the stop completed.
