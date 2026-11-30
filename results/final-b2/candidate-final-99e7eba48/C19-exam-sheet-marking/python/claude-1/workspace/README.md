# Marking sessions on Dex (Python)

Two Flows, one controller.

| Piece | File | Role |
| --- | --- | --- |
| `MarkingSessionFlow` (ID `session-<n>`) | `marking/session_flow.py` | Waiting queue (Channel, FIFO), counts (one Attribute), at most 10 gradings at once, ends itself when idle |
| `SheetGradingFlow` (ID `grading-<session>-<sheet>`) | `marking/grading_flow.py` | One sheet's grading job, its own top-level Flow, so markers look it up / regrade it by its grading number |
| `ScoringService` | `marking/services.py` | Stub returning a fixed grade |
| `MarkingController` | `marking/controller.py` | Starts a session, submits sheets, reads counts and grades |

## How the rules are met

- **Burst intake**: `submit_sheet` RPC checks `waiting < 2000` under the counts lock,
  increments `waiting`, publishes to the queue Channel. Full -> `SESSION_FULL` (send again later).
- **Max 10 at once**: `DispatchSheets` is the single writer of the counts. Its wait takes at most
  `10 - in_flight` sheets; when 10 are in flight it waits only for grading reports.
  "Being graded" is committed *before* `StartSheetGradings` starts the children (stable Flow ID + request ID, so retries never double-start).
- **Self-ending without losing a sheet**: when `waiting == 0` and nothing is in flight, the Step closes
  with `force_complete_if_channels_empty(...)`. A sheet published at that instant keeps the Channel non-empty,
  so the Flow loops and grades it instead of closing. After close, `submit_sheet` hits a closed Flow and the controller returns `SESSION_ENDED`.
- **Counts**: `get_session_counts` reads one Attribute (consistent snapshot: graded / grading / waiting / failed) plus open/ended status. Works after the session ended.
- **Grading job**: `ScoreSheet` (calls the scoring service, 90 min method + heartbeat timeout, 3 attempts) -> `ReportSheetOutcome`
  (publishes a report to the session through a lock-free RPC). If scoring keeps failing, the sheet is recorded `failed` and reported, so the session cannot hang.

## Run

```bash
dexcli dev                       # note the printed Dex Server address
uv sync
uv run python -m marking.controller 127.0.0.1:8801   # demo
DEX_SERVER=127.0.0.1:8801 uv run pytest               # real-server tests (use a fresh dev server)
```

## Assumptions

- Sheet IDs are unique within a session (the sheet ID is the grading number's suffix); resending an accepted sheet is not de-duplicated by the session (a second grading start with the same number is a no-op, but the waiting count would be off).
- The first batch counts against the 2,000 waiting limit; overflow is listed in `refused_at_start` and the stations must resend it.
- A first batch of zero sheets ends the session immediately.
- "Graded" counts successful gradings; sheets whose scoring failed after retries are counted separately as `failed` and are not in `graded`.
- Submit lock contention (many stations at once) is retried by the controller with jittered backoff; if still contended it returns `SESSION_BUSY`, meaning "send again".
- If an operator stops a grading Flow by hand, its report never arrives and the session stays open; reconciliation of stopped children is not implemented.
- The FDG analyzer reports only a `start_input_unresolved` warning (no start form is built; there is no UI).
