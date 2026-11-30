# Exam marking

A marking session has a durable FIFO waiting list and ten durable grading
slots. Dex commits admission, slot changes and session counts under the same
Attribute lock. The Step that releases the last slot closes the session in
the same commit if the queue is empty. Admission either commits first and
claims a slot or a queue place, or sees the session closing and is refused.

Each slot starts a top-level grading Flow using the grading number and a stable
start request ID. The slot watches that specific Dex run until it is terminal.
Scores are stored on the grading run. Exhausted scoring retries are visible as
failures and release the slot after the service's maximum call duration has
passed. This lets a later regrade recover a failed sheet.

Regrades for an open session use its slots and waiting list. After the marking
session drains, a separate intake for that session schedules regrades using the
same limits. The two intakes never score simultaneously. A regrade uses the
same grading number and creates a new Dex run, so a lookup by grading number
returns the latest run. A second regrade for the same sheet can be requested
after its current attempt finishes.

## Install and run

Use Python 3.11 or later with a running Dex Server. The worker reads the
provided scoring service address from `DEX_TEST_SERVICES_URL`. Both commands
read `DEX_SERVER_ADDRESS`, which defaults to `127.0.0.1:8801`.
`EXAM_MARKING_STATE_DIR` optionally changes the local SDK cache directory.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
export DEX_SERVER_ADDRESS=127.0.0.1:8801
exam-marking-worker
```

Run the controller in another terminal using the same environment and virtual
environment. For example, save this first batch as `batch.json`.

```json
[
  {"sheet_id": "SH-1001", "candidate_number": "C-1001"},
  {"sheet_id": "SH-1002", "candidate_number": "C-1002"}
]
```

```sh
exam-marking start SESSION-42 batch.json
exam-marking submit SESSION-42 SH-1003 C-1003
exam-marking session SESSION-42
exam-marking grading "$grading_number"
exam-marking regrade "$grading_number" REQ-2026-001
exam-marking grading "$grading_number" --run-id "$previous_run_id"
exam-marking session SESSION-42 --regrading
```

The controller prints one JSON result per command. Start and submit return the
assigned grading numbers. A newly admitted sheet may still be waiting for its
grading Flow to start. The station should retry `retry_later` (waiting list
full) or `busy` (admission lock contention) using the same sheet ID and
candidate number. `closed` and `session_not_found` refuse the sheet.
A repeated submission during an open session returns the existing grading
number. A repeat with a different candidate number returns `conflict`.

A regrade takes a fresh request ID. Reuse it when retrying the current
operation after an uncertain response. `grading_in_progress` means the job
already has work in flight or waiting, so retry once that attempt finishes.
The session view counts sheets that have earned a score, plus the current
active and waiting work. A previously scored sheet can contribute to both
`graded` and `being_graded` during a regrade. `failed` counts failed
attempts. The separate post-session queue shows progress for its latest run.

## Assumptions

- Session numbers identify a single marking session. Sheet IDs are unique
  within a session, and each sheet keeps its candidate number.
- The initial batch is atomic. It must contain 1–2,010 distinct sheets,
  including up to ten assigned immediately to grading slots.
- Dex retention controls how long completed sessions, scores, previous
  grading runs, and their identities remain readable. Configure retention for
  the board's lookup period.
- The scoring endpoint does not advertise idempotency. A lost response can
  lead to a repeated scoring call after the uncertainty window.
