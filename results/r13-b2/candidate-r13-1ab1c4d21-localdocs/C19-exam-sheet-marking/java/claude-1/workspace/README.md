# Exam marking sessions (Dex, Java)

Build/test: `mvn test` (needs a Dex server at `DEX_SERVER_ADDRESS`, e.g. `dexcli dev`, and `DEX_TEST_SERVICES_URL`).
Run: `mvn -q dependency:build-classpath -Dmdep.outputFile=cp.txt && java -cp target/classes:$(cat cp.txt) com.exam.marking.Main`
(env: `DEX_SERVER_ADDRESS` default 127.0.0.1:8801, `PORT` default 8080, `WORKER_SLOTS` default 250).

HTTP controller: `POST /sessions`, `POST /sessions/{n}/sheets` (burst), `GET /sessions/{n}`,
`GET /gradings/{g}`, `POST /gradings/{g}/regrade`.

Design: `SessionFlow` (one per session, ID `session-<n>`): 10 worker Steps = max 10 concurrent gradings;
waiting list in two Channels (Dex limit 1000 each) for the 2000 cap; counts under one lock; the Step that
sees waiting=0 and grading=0 completes the Flow with forceCompleteIfChannelsEmpty. Submit RPC takes the same
lock, so a sheet is either counted before the end or refused after it. `GradingFlow` (ID = grading number
`G-<session>-<sheet>`) is a top-level Flow that calls the scoring service.

Assumptions: duplicate sheet IDs in a session are accepted once; a first batch over 2000 sheets is rejected;
a sheet whose scoring ultimately fails is counted as "failed" (not graded) so the session can still end;
regrade restarts the grading Flow but does not change session counts; lock conflicts are retried
briefly by the controller, then the station gets BUSY (send later).
