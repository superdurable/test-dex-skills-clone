# Exam marking sessions (Dex, Python)

Dex SDK `dex-python-sdk==1.45.17`. Python 3.12+ (tested 3.14).

## Design
- `MarkingSessionFlow` (`marking/session_flow.py`): one Flow per session, Flow ID `marking-session-<number>`.
  - `Intake` queues the first batch, then starts **10 `TakeSheet` slots** (the licence limit): each slot takes one
    waiting sheet, starts that sheet's grading job, waits for its result, records it, and takes the next.
  - `submit_sheet` RPC (stations): dedups by sheet id (`duplicate`), answers `full` at 2,000 waiting, else `accepted`.
    A sheet sent after the session ended is refused (`session_ended`).
  - Counters `waiting / grading / graded / failed` are Attributes guarded by one lock (`waiting`). Admission, taking a
    sheet, recording a result and the "idle -> end" decision all hold it, so a sheet accepted at the moment of ending
    is either counted (session stays open and grades it) or refused. A sheet counts as waiting until a slot commits
    taking it, so it is never invisible to the end check.
  - The waiting list is two Channels (a Channel holds 1,000 messages, the session 2,000).
- `GradeSheetFlow` (`marking/grade_flow.py`): one top-level Flow per sheet, **Flow ID = grading number**
  `grading-<len>-<session>-<sheet>` (url-quoted). It calls `POST /scoring/scores` (grading number sent along),
  heartbeating during the call, stores `grade-outcome`, and reports to the session through the `record_grade` RPC.
  The session also reconciles from the job's own state every 5 minutes if a report is lost.
- `controller.py`: `worker` (starts the process), `start-session`, `send`, `status`, `sheet`, `regrade`;
  `MarkingController` offers the same as methods (`launch_worker`, `start_session`, `send_sheet`, `send_burst`,
  `session_status`, `sheet_status`, `regrade`, `wait_session_ended`).

## Run
```
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
dexcli dev --dex-port P --web-port W --zd-data-dir .local/state --open=false --connectors-mcp=false
export DEX_SERVER_ADDRESS=localhost:P  DEX_TEST_SERVICES_URL=...   # scoring service
.venv/bin/python controller.py worker &
.venv/bin/python controller.py start-session S1 sheetA:cand1 sheetB:cand2
.venv/bin/python controller.py send S1 sheetC cand3
.venv/bin/python controller.py status S1
```

## Assumptions
- A first batch bigger than 2,000 starts with the first 2,000; `start_session` returns the rest as overflow
  (stations send them again later). Duplicate sheet ids in a session are accepted once.
- A sheet whose scoring fails permanently (HTTP 4xx, or retries exhausted after 4 h) is counted as `failed`, not
  `graded`; it no longer occupies a slot and the session can end.
- A regrade (`regrade`) starts a new run of the sheet's job (only when idle); it does not change session counts.
- Session counts and sheets are not deleted after the end; the closed run stays readable for Dex's retention period.
- A busy lock on submit is retried by the controller with backoff; after 12 attempts the station is told to send again.
