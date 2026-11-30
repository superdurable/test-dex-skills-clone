# Marking sessions

TypeScript application using `@superdurable/dex` 1.45.16. Run with Node 22 or 24 and a compatible Dex Server. Start a local server with `dexcli dev -open=false`; use the Server address it prints. Install with `npm ci` and compile with `npm run build`.

`createController(serverAddress)` in `src/controller.ts` starts the Worker and returns methods:

- `startSession(sessionNumber, firstBatch, requestId)` starts one session. The batch must contain 1–2,000 sheets.
- `submitSheet(sessionNumber, sheet, requestId)` returns `accepted`, `full`, or `ended`.
- `sessionState(sessionNumber)` returns waiting, grading and graded counts plus Flow status.
- `gradingState(gradingNumber)` reads the retained score and status.
- `regrade(sheet, requestId)` starts a new run of the grading Flow under the same grading number after the previous run is closed.
- `close()` shuts down the Worker and Client.

A sheet is `{ gradingNumber: string, sheet: string }`. Session numbers and grading numbers must be globally unique for their respective kinds, and each accepted sheet must have a distinct grading number. Supply a stable, unique request ID for each logical start or submission; reuse it only to retry the same request after an unknown outcome. A `full` result is final for that request ID: use a new ID for the station's later attempt. Session IDs cannot be reused. The scoring function is a fixed-result placeholder, not a real service.

The first batch's waiting count is initialized atomically with the session start. Submission locks the counts, checks capacity, and publishes to a durable Channel in the same transaction. One dispatcher consumes sheets and completion messages, starts at most ten grading branches, and updates counts. The final completion uses `forceCompleteIfChannelsEmpty` so a concurrent accepted publication either prevents closure or is refused when the run closes. Counts include work selected by the dispatcher but not yet committed as grading; status and counts are separate reads and can straddle a transition. The mock service returns immediately; the grading branch supports long-running jobs with heartbeats and a bounded wait.

Limitations: the caller must ensure grading numbers are unique; uniqueness is not enforced across submissions. The direct regrade method is outside the session dispatcher and does not enforce the per-session license limit when regrades overlap each other or an open session. A production integration needs regrades routed through a durable session-aware admission mechanism. A failed grading Flow is retried by the session branch, but this sample has no manual recovery path for a permanently failed job. A missing session is reported as `ended` by `submitSheet` because Dex's closed-or-missing error combines the two cases. The example has no authentication boundary.
