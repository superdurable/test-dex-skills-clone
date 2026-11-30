# Marking sessions on Dex (TypeScript)

Build: `npm install && npm run build`. Run: `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> PORT=8080 DEX_TEST_SERVICES_URL=<scoring url> npm start`
(the controller also runs the Dex Worker).

## Design
- `MarkingSessionFlow` (Flow ID = session number): state is `session-state` (counts, written under one Attribute lock) plus two
  waiting Channels (Dex caps a Channel at 1000 messages, the session at 2000 waiting). Ten `TakeSheet` lanes are the 10-at-once limit.
  Lane: TakeSheet -> StartGrading -> AwaitGrading (Timer poll every 15 s, holds no Worker slot) -> RecordResult -> TakeSheet.
- `SheetGradingFlow` (Flow ID = grading number `GR-<len(session)>-<session>-<sheet>`): one Step calling `POST /scoring/scores`
  with the grading number as `grading_number`.
- Admission (`acceptSheet` RPC) and the end-of-session decision (`RecordResult`) share the state lock, so a sheet admitted at the
  last moment counts as waiting and the session cannot end before it is graded; after the end the RPC answers "ended".

## Controller (HTTP)
- `POST /sessions` `{sessionNumber, sheets:[{sheetId,candidateNumber}]}` -> 201 (409 if the session exists; 1..2000 sheets)
- `POST /sessions/:s/sheets` one sheet, or `{sheets:[...]}` -> 202 accepted, 200 duplicate, 429 full (send again later), 410 ended, 404 unknown
- `GET /sessions/:s` -> graded / beingGraded / waiting (+ gradingFailed, status open|ended)
- `GET /sessions/:s/sheets/:sheetId`, `GET /gradings/:gradingNumber` -> grading status and score

## Assumptions
- Sheet IDs are unique per session; a repeated send of an accepted sheet is a no-op ("duplicate").
- A sheet whose grading job fails for good (scoring 4xx, retries exhausted) counts as `gradingFailed`, not graded, and does not block the end.
- The first batch must have 1..2000 distinct sheets. Ids match `[A-Za-z0-9_.-]`.
- Admissions in one controller process are serialized per session; a lock conflict with a Step is retried for up to 20 s, then 503.
