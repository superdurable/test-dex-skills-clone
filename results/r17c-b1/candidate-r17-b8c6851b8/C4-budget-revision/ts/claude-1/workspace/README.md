# Budget revision round (Dex, TypeScript)

- `src/revision-round-flow.ts` – `RevisionRoundFlow`: one Flow per round.
- `src/controller.ts` – minimal HTTP controller (Worker + Client in one process).
- `src/services.ts` – HTTP calls (node:http, no client-side timeout; checks may take hours).

Run: `npm install`, then `DEX_ADDRESS=<dex host:port> CONTROLLER_PORT=8080 npm start` (needs `DEX_TEST_SERVICES_URL`).

- `POST /rounds` `{"roundId":"q4","adjustments":[{"department":"Marketing","amountUsd":100}]}`
- `GET /rounds/q4` – per-department state, and report when finished
- `GET /rounds/q4/report?waitMs=60000&format=text` – wait (bounded) and fetch the report

## Design
Start step seeds all departments and fans out one `CheckApproval` Step each (parallel, own retries).
A passed department waits for the single `apply-turn` token (Channel), then runs OpenDraft -> ComputeFigures -> SaveSheet
as separate Steps (2 attempts each; a failed save retries without recomputing). Every exit (saved, failed, withdrawn)
returns the token, so no outcome blocks others. A collector Step waits for one `finished` message per department and
completes the Flow with the report (also stored as Attribute `report`).

## Assumptions
- Approval result other than "passed", or approval failing twice, = outcome "failed" (reason given), never applied, so no apply times.
- "Applying started" = the moment the department takes the apply turn; "finished" = when saved/failed/withdrawn is recorded.
- Department names are unique within a round (controller rejects duplicates). Max ~1000 departments per round (Dex Channel/Step limits).
- The spreadsheet service has no idempotency key; a retry after an unknown outcome could repeat a call.
- Flow has no overall timeout.
