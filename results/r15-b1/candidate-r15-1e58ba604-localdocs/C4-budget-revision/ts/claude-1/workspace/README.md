# Quarterly budget revision round (Dex, TypeScript)

- `src/flow.ts` – `BudgetRevisionRoundFlow` (the process). `src/services.ts` – HTTP calls to the provided services (`DEX_TEST_SERVICES_URL`). `src/controller.ts` – minimal CLI controller.
- Build: `npm install && npm run build`. Run a local Dex: `dexcli dev -dex-port 38801 -web-port 38802 -zd-data-dir .dev/state`.
- `DEX_SERVER_ADDRESS=127.0.0.1:38801 node dist/controller.js worker` (keep running), then `start <roundId> sample.json`, `status|report|wait <roundId>`.

## Design
- One Flow per round. `StartRound` fans out one `CheckApproval` Step per department (parallel, each with its own retries/failure route) plus one `ApplyNext` Step.
- A passed/rejected/failed check is published to one Channel. `ApplyNext` → `OpenDraft` → `ComputeFigures` → `SaveSheet` → `RecordOutcome` → `ApplyNext` is a single chain, so only one adjustment is ever between draft-open and save. Applying happens in the order checks finish.
- Each stage is its own Step: 2 attempts max, then `RecordApplyFailure` (outcome `failed`) and the chain moves on. A failed save retries only the save. Compute's 409 `obsolete` → `withdrawn`, nothing saved.
- When every department has an outcome, `BuildReport` stores a readable text report (Attribute `report-text`, also `report` JSON and the Flow's completion output) with outcome, start and finish time of applying per department.

## Assumptions
- The approval check also gets 2 attempts; if it fails, the department is `failed` (no start/finish times). A non-`passed` result is recorded as `rejected` (an extra outcome label) and never applied.
- "Started applying" = chain picks the adjustment up (before open draft); "finished" = saved/failed/withdrawn recorded.
- Department names are unique within a round (the spreadsheet service keys drafts by department); the controller rejects duplicates. Fewer than ~1000 departments per round (Dex Channel/Step limits).
- No Flow timeout, since none was specified. There are no human actions beyond starting the round.
- Verified locally against the provided services with injected faults (obsolete, open-draft 503 x2, save 503 x1). The 4h approval path was exercised only at the test environment's accelerated speed.
