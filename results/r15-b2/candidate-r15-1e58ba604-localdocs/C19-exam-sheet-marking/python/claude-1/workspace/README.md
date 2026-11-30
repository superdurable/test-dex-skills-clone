# Exam marking sessions on Dex (Python, dex-python-sdk 1.45.17)

- `marking/flows.py` – process code: `SessionFlow` (Flow ID = session number) and `GradingFlow`
  (one top-level Flow per sheet, Flow ID = grading number `grading-<session>-<sheet>`, calls
  `POST $DEX_TEST_SERVICES_URL/scoring/scores`).
- `marking/app.py` – wiring (Registry, Worker, Client). `marking/controller.py` / `controller.py` – controller.
- Run: `python controller.py --address HOST:PORT serve` (the Worker), and
  `start-session <no> <N | id:cand,id:cand>`, `send <no> <sheets>`, `status <no>`.
  Python API: `MarkingController.start_session / send_sheets / session_state`.
- `scripts/demo.py`, `scripts/burst_test.py` – end-to-end checks against a real Dex server.

## Design
- 10 identical grading slots (Steps) per session = the licence limit. A slot's sheet is a separate grading
  Flow; the slot waits for it and reads the Flow's run status (not just a report) to book the outcome.
- Waiting list: two intake Channels (1000 each, Dex's per-Channel limit) = 2000 waiting. `send_sheets`
  is a lock-free RPC (stations never block each other); sheets that don't fit are answered `full` /
  `partial_full` (the first `accepted` sheets were taken, send the rest later).
- Session end: after each booking, if nothing is being graded, `ForceCompleteIfChannelsEmpty` checks the
  Channels atomically with the close. A sheet that committed first keeps the session open; one that comes
  later is refused (`session_ended`).
- Counts (`session_state`): graded, failed, grading, waiting.

## Assumptions
- Initial batch beyond 2000 sheets: extra sheets are dropped and counted (`refused-at-start`).
- A sheet whose grading ends without a score (scoring 4xx, or retries exhausted) counts as `failed`, not graded,
  and frees its slot.
- Sheet IDs are unique per session; a re-sent sheet is not deduplicated (use a stable `burst_id` to retry a burst).
- `waiting`/`grading` may be off by up to 10 for a moment while a slot moves a sheet from queue to grading.
- A send during the brief opening of a session is answered `full` (try again).
