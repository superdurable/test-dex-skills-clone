# Parking sync agreement (Dex, Python)

Files: `parking_sync/flow.py` (the Flow), `worker.py` (Worker), `controller.py` (CLI controller).
Setup: `uv venv .venv && uv pip install -r requirements.txt`; needs a Dex server (`dexcli dev`), `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`.

Run: `python worker.py`, then
`python controller.py start <id> 360 [interval_seconds=21600]`, `now <id>`, `skip-next <id>`,
`retry <id> <n>`, `skip <id> <n>`, `status <id>`, `wait <id> [s]`.

Design: `ScheduleExport` waits (Timer to the planned 6h mark, raced with an operator command channel) and
starts each export as a separate `ExportBooking` Step, so slow exports never move the rhythm. Timer targets
are computed from the planned time (no drift); "now"/"skip" re-anchor the rhythm at that moment.
Booking uses reference `<agreement>-export-<n>` (exactly once). 3 attempts, then `RecordFailure` stores
export number + reason and `AwaitDecision(n)` waits per export for retry/skip. The Flow completes when
booked + skipped == total. `status` shows exports done and failed exports awaiting a decision.

Assumptions: operator commands queue (each applies to the next unscheduled export; refused if none is left);
a retried export gets another 3 attempts; "done" = booked or skipped; a decision for an export not waiting is rejected;
decide RPC may return a lock-conflict error on rare contention — just repeat it.
