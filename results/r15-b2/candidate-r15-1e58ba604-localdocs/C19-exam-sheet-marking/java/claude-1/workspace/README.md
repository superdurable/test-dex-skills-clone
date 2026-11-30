# Marking sessions (Dex, Java)

Dex SDK `io.superdurable:dex-sdk:1.45.2` (server-zd 0.1.37 compatible), Java 21+.

## Run
    dexcli dev -dex-port 18801 -open=false          # or any Dex server
    DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 mvn -q exec:java   # needs DEX_TEST_SERVICES_URL

## Controller (HTTP, JSON)
- `POST /sessions` `{"sessionNumber","sheets":[{"sheetId","candidateNumber"}]}` -> 201, 409 if number used
- `POST /sessions/{n}/sheets` one sheet or `{"sheets":[...]}` -> 202 accepted (also re-sent duplicates),
  429 full/busy (send again later), 409 session ended, 404 unknown session
- `GET /sessions/{n}` -> `graded`, `grading`, `waiting` (+ `failed`, `total`, `state` OPEN/ENDED)
- `GET /gradings/{gradingNumber}` -> status/score of one sheet's grading job

## Model
- `SessionFlow` (Flow ID `session-<n>`): sheets wait in two Channels (1000 each = 2000 cap; the
  full Channel itself refuses). Ten worker slots (`TakeNextSheet` -> `AwaitGrading`) give the 10-at-once limit.
  `AwaitGrading` ends with `forceCompleteIfChannelsEmpty(waiting-a, waiting-b, in-progress)`: the session
  ends atomically only when nothing waits or is graded; a sheet accepted at that moment keeps it open,
  and one sent after is refused (the RPC fails on the closed/closing Flow).
- `GradingFlow` (Flow ID = grading number `grading-<session>-<sheet>`): one scoring call
  (`POST /scoring/scores`, heartbeats, 5 attempts, failure route marks FAILED). Started idempotently; the
  session reads its run status via `waitForFlow`.

## Assumptions
- Grading number is `grading-<session>-<sheetId>` (URL-encoded); sheet ID is unique per session; a re-sent
  sheet is acknowledged, not graded twice.
- "Waiting" excludes the up-to-10 sheets being graded, so up to 2010 sheets can be accepted at once.
- A grading job that fails permanently counts as `failed` (not graded) and lets the session end.
- Ended session numbers cannot be reused. Regrading is done on the grading Flow by its number in Dex tooling.
