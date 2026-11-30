# Exam marking sessions on Dex (Python)

Python, `dex-python-sdk==1.45.17`, `dexcli` v1.48.0.

## Design

Two top-level Flows. A session and a sheet's grading job have different owners, lifecycles and lookup keys.
They talk only once per sheet: a start and a completion report.

| Flow | Flow ID | Role |
| --- | --- | --- |
| `MarkingSessionFlow` (`marking/session_flow.py`) | the session number | Holds waiting sheets, dispatches grading, counts results, ends itself when idle |
| `SheetGradingFlow` (`marking/grading_flow.py`) | the grading number, `grading-<session>-<sheet id>` | Calls the scoring service, keeps status and score, reports to the session |

Session rules:

- **Waiting sheets** are the `sheets-waiting` Channel. Stations send bursts through the `accept_sheets` RPC.
  - The RPC holds an `admission` lock and checks the Channel size.
  - It takes sheets up to 2,000 and returns the rest as "send again later".
  - Lock contention is retried briefly, then also reported as "send again later".
- **At most 10 graded at once.** The `sheets-grading` AttributeMap, keyed by grading number, holds at most 10 entries.
  - The single `ProcessSession` Step waits for results, or for as many waiting sheets as there are free slots.
  - It starts the grading jobs and loops.
- **Ending.** When nothing is being graded, `ProcessSession` returns `force_complete_if_channels_empty` on the waiting and results Channels.
  - Dex does the empty check and the close atomically.
  - A sheet accepted at that moment keeps the session open, so it is graded.
  - A sheet whose acceptance loses the race is rejected, because the RPC is transactional and the Flow is closed. The station is told the session ended.
- **Counts** come from the read-only `get_session_counts` RPC, which also works after the session ended.
  - It returns graded, failed, grading (map size) and waiting (Channel size).
  - A sheet is briefly in neither "waiting" nor "grading" while its dispatch Step commits.

Grading job: `ScoreSheet` (up to 2 h, 3 attempts) → `ReportToSession`, or `RecordGradingFailure` → `ReportToSession` after retries are exhausted.
`ReportToSession` retries until the session accepts the report. A failed sheet still frees its slot and counts under "failed".

The scoring service is injected (`marking/services.py` returns a fixed score). Nothing calls a real service.

## Controller

`marking/controller.py` — `MarkingController`:

| Method | Does |
| --- | --- |
| `start()` / `stop()` | Run the Worker and Client |
| `start_session(session_number, first_sheets)` | Open a session |
| `submit_sheets(session_number, sheets)` | Station burst. Returns `ACCEPTED`, `SEND_AGAIN_LATER`, `SESSION_ENDED` or `UNKNOWN_SESSION`, with the sheet IDs for each |
| `get_session(session_number)` | Graded, failed, grading, waiting, ended |
| `get_grading(grading_number)` | Status and score of one sheet job |

## Run

```bash
python3 -m venv .venv && .venv/bin/pip install dex-python-sdk==1.45.17
dexcli dev                                   # local Dex Server and Dex Web (gRPC on 8801)
.venv/bin/python demo.py                     # end-to-end check; DEX_SERVER=host:port to override
for f in session_flow grading_flow; do dexcli visualize marking/$f.py --schema-version 2.0 --json --out /tmp/fdg-$f; done
```

Sheet IDs must be unique within a session. Stations that retry the same burst are deduplicated by a stable RPC request ID.

Not built: a regrade action. A marker can find a job by grading number in Dex Web or `get_grading`.
