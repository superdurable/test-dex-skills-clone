# Quarterly budget revision round (Dex, Python)

One Flow run (`BudgetRevisionRoundFlow`) is one round; the round ID is the Flow ID.

- **Checks in parallel**: `StartRound` fans out one `CheckApproval` per department.
- **One adjustment at a time**: a passing department waits on the `revision-turn` token Channel
  (`AwaitTurn`), then `OpenDraft` -> `ComputeFigures` -> `SaveSheet`. Every exit (saved, withdrawn,
  failed at any stage) goes through `RecordOutcome`, which returns the token, so a failed or withdrawn
  adjustment never blocks the rest. Order between departments is not guaranteed.
- **Retries**: each stage is its own Step with 2 attempts, then it is recorded as failed. A save retry
  does not recompute. "Obsolete" during compute is a result, not an error: recorded as withdrawn, nothing saved.
- **Report**: `CompileReport` waits until every department settled, then writes a table to the
  `round-report` Attribute (also the Flow result) with outcome, start and finish time per department.
  Times come from the Step's `first_attempt_at` (stable across retries, no wall clock in logic).
- Test flags on `Adjustment`: `fail_open_draft`, `obsolete`, `fail_save` (fake spreadsheet service only).
- External services are fakes in `budget_revision/fake_services.py`.

## Run
```
uv venv .venv && uv pip install --python .venv/bin/python dex-python-sdk==1.45.17 pytest pytest-asyncio
dexcli dev -dex-port 8801 -web-port 8802      # local Dex Server + Dex Web
.venv/bin/python -m budget_revision.app       # Worker
.venv/bin/python -m budget_revision.controller start Q4-2026 adjustments.json
.venv/bin/python -m budget_revision.controller state Q4-2026
.venv/bin/python -m budget_revision.controller report Q4-2026
```
Tests (real server on 18801): `dexcli dev -dex-port 18801 -web-port 18802 -open=false`, then `.venv/bin/python -m pytest tests`.
Graph check: `dexcli visualize budget_revision/budget_revision_flow.py --schema-version 2.0 --json --out /tmp/fdg --python .venv/bin/python`.
