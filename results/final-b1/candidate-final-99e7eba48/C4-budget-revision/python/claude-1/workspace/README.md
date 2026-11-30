# Budget revision round (Dex, Python, dex-python-sdk 1.45.17)

Run: `dexcli dev`, then `.venv/bin/python -m budget_round.controller`.
Files: `budget_round/flow.py` (Flow), `fakes.py` (fixed-result services),
`app.py` (Worker + Client), `controller.py` (start / read state / wait for report).

Design: one Flow per round. Each department is a parallel branch (Join) that
checks approval, then takes a single ledger token (critical section) for
open draft -> compute -> save. Every exit (saved, withdrawn, failed) returns the
token and reports to the Join; the report Step runs when all branches report.
Assumptions: a rejected approval or an approval check failing twice is recorded
as FAILED (never started); report timestamps are audit stamps taken in Execute
(UTC); extra test flags `approval_rejected` and `fail_approval_check` exist.
There are no human actions, so the controller only starts, reads and waits.
