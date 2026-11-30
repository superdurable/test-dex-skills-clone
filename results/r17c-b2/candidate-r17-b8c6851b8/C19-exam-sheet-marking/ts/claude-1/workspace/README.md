# Exam marking sessions on Dex

Run: `npm install`, then `DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=<scoring url> PORT=8080 npm start`.

Controller (HTTP/JSON, no UI), `src/controller.ts`:
- `POST /sessions {sessionNumber, sheets:[{sheetId,candidateNumber}]}` start a session (1..2000 distinct sheets)
- `POST /sessions/:n/sheets {sheets}` station burst. Per-sheet answer accepted | duplicate | full | not-ready. 429 = send again later, 409 = session ended, 404 = unknown session
- `GET /sessions/:n` graded / failed / grading / waiting counts and open|ended
- `GET /gradings/:gradingNumber`, `POST /gradings/:gradingNumber/regrade`

Design: `MarkingSessionFlow` (Flow ID `session-<n>`) has 10 worker Steps (Take -> Grade -> Finish loop). Waiting sheets sit in two Channels (1000 pending each, 2000 total). One lock serializes admission, counters and the end-of-session decision, so a sheet is either counted before the session ends or refused after. Grading is a top-level `GradingFlow` per sheet (Flow ID `GR-<session>-<sheet>`) that calls the scoring service.

Assumptions: a grading job that ends without a score is counted as `failed` and the session still ends; sheet IDs are unique per session (resends are `duplicate`); the first batch must have 1..2000 sheets.
