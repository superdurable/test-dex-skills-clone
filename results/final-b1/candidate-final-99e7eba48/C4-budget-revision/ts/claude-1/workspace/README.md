# Budget revision round (Dex, TypeScript)

One `BudgetRevisionRoundFlow` run = one quarterly round. Start input: a list of adjustments (one per department).

- `src/budget-revision-round-flow.ts` – the Flow (Steps, state, view RPCs for Dex Web)
- `src/services.ts` – service interfaces and fixed-result fakes (approval + spreadsheet); flags `failOpenDraft`, `obsolete`, `failSave`
- `src/controller.ts` – `startRound`, `getRoundState`, `waitForRound`
- `src/main.ts` – wiring (`startApplication`) and a demo round

Commands: `npm run check` (type check + FDG render, must be `valid`), `dexcli dev --flow-rendering-dir build/fdg`,
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8803 npm start`.

Design: per department a branch (parallel Steps + Join). Approval checks run concurrently; a passing branch waits for the
single `revision-slot` token (critical section), then OpenDraft → ComputeRevision → SaveRevision, each Step retried on its own
(2 attempts). Every exit (saved, withdrawn, failed) returns the token and reports to the Join; the last Step builds the report.
