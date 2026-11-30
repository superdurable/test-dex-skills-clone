# Exam marking sessions on Dex (TypeScript)

SDK `@superdurable/dex` 1.45.16, `dexcli` 1.48.0-dev, Dex Server 0.1.37.

## Model
- **MarkingSessionFlow** — one run per session; Flow ID `session-<number>`.
  - `QueueFirstBatch` publishes the first batch to the `sheet-arrivals` Channel (the waiting queue).
  - `DispatchSheets` loops: it waits for arrivals (up to the free slots, max 10 in grading) or grading reports, starts one grading per sheet, counts finished ones.
  - `EndSessionIfIdle` ends the session when nothing waits or is graded. It holds the same lock as the `submitSheet` RPC, so a sheet accepted at that moment makes it go back to dispatching, and a sheet sent after it is refused.
  - RPCs: `submitSheet` (accepted / full / ended), `reportGrading`, `getSessionCounts`.
- **GradingFlow** — one run per sheet; Flow ID is the grading number `grading-session-<n>-<seq>`. Calls the scoring service (up to 1 h, 3 attempts), stores a `grading-record`, and reports to its session. If scoring fails for good, the grading is recorded as failed and still reported, so the session never hangs.
- `MarkingController` (`src/controller.ts`): `startSession`, `submitSheet`, `getSessionCounts`, `getGrading`, `regradeSheet`. `src/main.ts` starts the app and uses each action once. The scoring service is a fixed-result function (`src/services.ts`).

## Run
```
npm install && npm run build
dexcli dev                                  # Dex Server 127.0.0.1:8801, Dex Web
npm start                                   # demo run (DEX_FLOW_SERVICE_ADDRESS to override)
npm run test:integ                          # real-server tests; use an isolated `dexcli dev` (own ports/data dir)
```

## Assumptions
- Sheet IDs are unique per session. A station that resends the same sheet after a lost answer gets it graded twice.
- "Waiting" = accepted but not yet handed to grading. A session holds at most 2,000 waiting; the first batch must be 1..2000 sheets.
- A session number can't be reused, even after it ended. Starting the same number with the same first batch is an idempotent retry.
- "Graded" counts finished gradings; a grading that failed for good is counted under `failed`, not `graded`.
- A regrade starts a new run of the same grading Flow ID (same grading number), is not counted again by the session, and is refused while the grading is running.
- Sessions check every 15 min that running gradings can still report (guards a lost report).
- `submitSheet` serializes per session in a process and retries lock conflicts with jitter; after 12 tries it answers `busy-send-again-later`. A station talking to several controller processes sees more of these under heavy bursts.
- Counts of ended sessions stay readable while Dex retains the run.
- Not done: Dex Web Summary/Display/Actions metadata (only Step group/explanation directives); `dexcli visualize` reports only start-form warnings. Authentication/TLS are not configured.
