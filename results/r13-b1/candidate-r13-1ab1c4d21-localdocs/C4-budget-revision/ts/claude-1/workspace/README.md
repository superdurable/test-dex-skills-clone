# Budget revision round (Dex, TypeScript)

Run: `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=<services> CONTROLLER_PORT=8080 npm start`

Controller: `POST /rounds {roundId, adjustments:[{department, amountUsd}]}` · `GET /rounds/:id` (stage/outcome per department) ·
`GET /rounds/:id/wait?ms=` · `GET /rounds/:id/report[?format=json]` (finance report, 404 until the round ends).

Design (`src/flow.ts`, one Flow `BudgetRevisionRoundFlow`, Flow ID = round id):
- StartRound fans out one `CheckApproval` Step per department (parallel; 4.5h method/heartbeat timeout) and one `FinalizeRound`.
- A passed check goes to `AcquireSheet`, which waits for the single token in the `sheet-turn` Channel. The token is held through
  OpenDraft → ComputeFigures → SaveSheet and is re-published by every exit (saved, withdrawn, any failure route), so applications never overlap.
- Each stage is its own Step with 2 attempts, then a per-stage failure Step records `failed`. A 409 obsolete on compute records `withdrawn`.
- Each conclusion writes the outcome and publishes to `concluded`; FinalizeRound waits for N messages and writes the report
  (Attributes `report-text`, `report-data`; also the Flow's output).

Assumptions: one adjustment per department (duplicates rejected); an approval result other than `passed`, or an approval call failing twice,
is recorded as `failed` with start/finish `-` (never applied); "started" = the moment the department gets the sheet turn, "finished" =
save/withdraw/failure recorded; a failed save leaves its draft open at the service (no cancel endpoint). An empty round ends at once with an empty report.
