# Marking sessions (Dex, TypeScript)

SDK `@superdurable/dex` 1.45.16, `dexcli` 1.48.0 (FDG analyzer needs TypeScript 5.x, pinned).

## Shape
- `MarkingSessionFlow` (Flow ID `marking-session-<number>`): one Flow per session.
  - Waiting sheets are the Channel `waiting-sheets`; its size is the waiting count.
  - 10 `TakeSheet` slot Steps run in parallel = the licence limit of 10. A slot takes a sheet,
    starts its grading job, waits for it (`GradeSheet`), counts it, and takes the next.
  - `submitSheet` RPC: lock on `admission` makes the 2,000 limit exact; returns `full` when reached.
  - Session end: the slot that finishes the last grading completes with
    `forceCompleteIfChannelsEmpty(waiting-sheets)`, an atomic check. A sheet accepted at that moment
    keeps the slot working; a sheet sent afterwards hits a closed Flow and is refused.
  - `getSessionCounts` RPC (read-only): waiting, grading, graded, failed.
- `SheetGradingFlow` (Flow ID = grading number `grading-<session flow id>-<sheet id>`): top-level Flow per sheet,
  so markers look it up/regrade by that ID. Calls the scoring service (`src/scoring-service.ts`, fixed result).
  After 5 failed attempts it records `failed`; the session counts it as failed so the session can still end.
- `MarkingController` (`src/controller.ts`): `startSession`, `submitSheet`, `getSessionView`, `getGrading`, `waitForSessionEnd`.

## Commands
- `npm run check` types; `dexcli visualize --json --open=false --out - --language typescript src/marking-session-flow.ts` FDG.
- `dexcli dev` then `DEX_FLOW_SERVICE_ADDRESS=<printed address> npm start` (demo) or `npm test` (real-server tests).

## Notes
- Sheet IDs are unique per session (they form the grading number). First batch: 1..2000 sheets.
- Regrade is not built; the grading Flow ID is the lookup key.
