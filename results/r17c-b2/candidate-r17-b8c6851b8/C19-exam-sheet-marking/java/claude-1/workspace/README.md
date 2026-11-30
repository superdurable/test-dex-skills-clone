# Marking sessions (Dex, Java)

Run: `dexcli dev --dex-port P --web-port W` (own state dir), then
`mvn -q compile && DEX_SERVER_ADDRESS=localhost:P PORT=8090 DEX_TEST_SERVICES_URL=... mvn -q exec:java`.
Dependency: `io.superdurable:dex-sdk:1.45.2` (pom.xml). Java 21.

## Controller (HTTP/JSON)
- `POST /sessions` `{"sessionNumber","sheets":[{"sheetId","candidateNumber"}]}` start (201; 409 if the number was used with another request; 429 if first batch > 2010 sheets)
- `POST /sessions/{n}/sheets` `{"sheets":[...]}` stations send sheets. 200 ok; 429 + per-sheet `FULL` = send again later; 409 = session ended; 503 = busy/unknown outcome, resend (duplicates are ignored by sheet id)
- `GET /sessions/{n}` -> graded, grading, waiting (+failed, status)
- `GET /gradings/{gradingNumber}` and `POST /gradings/{gradingNumber}/regrade` (grading number = `G-<session>-<sheetId>`)

## Design
- `SessionFlow` (Flow ID `session-<n>`): one `session-state` Attribute holds counts, waiting list (max 2000) and known sheet ids; the submit RPC and the finishing Step share one lock, so admission and "end when idle" are atomic.
- Up to 10 slot chains: StartGrading -> AwaitGrading (5 s Timer poll of the grading run status by Run ID) -> FinishGrading, which takes the next waiting sheet or ends the session (forceComplete in the same commit as status ENDED).
- `GradingFlow` (Flow ID = grading number): one Step calls `POST /scoring/scores` with heartbeats, 5 attempts / 6 h, 12 h Flow timeout; score stored in an Attribute.
