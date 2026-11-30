# Quarterly budget revision

A single `BudgetRound` run owns one round. It fans out independent approval checks, then uses a one-token Dex Channel to serialize each spreadsheet revision from draft opening through save. Each provider stage has its own two-attempt retry and failure route; a withdrawn or failed branch returns the token. A join waits for every department and stores the report as a retained Attribute. Empty rounds complete immediately. Approval and spreadsheet functions are deterministic stand-ins; amounts are integer cents.

The report timestamps are Dex server timestamps for the first attempt of the token handoff and the subsequent terminal recording step, in UTC with one-second precision. For a failure before a token is acquired, the start time is absent. These timestamps describe the application interval, not provider-side audit timestamps.

## Design and boundaries

Flow ID and start request ID are supplied by the controller; IDs cannot be reused. Input has a finite list of unique department names and initial balance. Fan-out uses one branch per adjustment and the join count is the input length. No SubFlows, external storage, RPCs, timers, connectors, or human actions are needed. The controller starts the round and reads its final durable report; there are no user actions within the requested process. The report is a single bounded-by-input Attribute. The token is published once at start, taken by a handoff-only Step, and returned on every normal, withdrawn, and exhausted-retry exit. Shared balance is accessed only while holding that token. Each Step is a commit boundary; the computed draft is passed to save, so save retries do not recompute. Calls have bounded Dex execution timeouts; the fixed fake operations have no external effects or uncertain outcomes. A real spreadsheet integration must use provider idempotency and reconcile unknown saves before releasing the token.

## Run

```sh
uv venv --python 3.12
uv pip install --python .venv/bin/python -r requirements.txt
dexcli dev --open=false --connectors-mcp=false --zd-data-dir .dex-data --flow-rendering-dir definitions
.venv/bin/python controller.py
```

The controller starts a Worker, starts a unique sample round, waits up to 60 seconds and reads its report. It exercises saved, open-failed, obsolete, and save-failed outcomes. Set `DEX_ADDRESS` to the server address if it differs from `127.0.0.1:8801`. For graph validation: `dexcli visualize budget_round.py --schema-version 2.0 --json --out definitions/budget_round`.
