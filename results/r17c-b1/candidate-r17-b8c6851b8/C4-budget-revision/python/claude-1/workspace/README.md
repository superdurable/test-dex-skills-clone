# Budget revision round (Dex, Python)

Install: `python -m venv .venv && .venv/bin/pip install .`  (Dex SDK `dex-python-sdk` pinned in pyproject.toml)

Run (needs a Dex server, e.g. `dexcli dev`, and `DEX_TEST_SERVICES_URL`):
- `python controller.py --dex-address HOST:PORT worker`
- `python controller.py --dex-address HOST:PORT start ROUND_ID Marketing=100 Sales=-50`
- `python controller.py --dex-address HOST:PORT status ROUND_ID` / `report ROUND_ID --wait 600`

Design: one Flow per round. StartRound fans out one CheckApproval Step per department (parallel, 5h timeout, 2 attempts).
A passed check goes to EnterSpreadsheet, which takes a single token Channel message (critical section); OpenDraft ->
ComputeFigures -> SaveSheet are separate Steps with 2 attempts each; every exit (saved/failed/withdrawn) returns the token,
so failures never block others. BuildReport waits for one result per department and writes the report (Attribute `round-report`
and Flow output) with outcome, applying start/finish times (UTC).

Assumptions: department names are unique in a round (service is keyed by department; duplicates fail the round);
a non-"passed" approval result is recorded as `failed` ("approval not passed"); a draft left open after a failed
compute/save cannot be discarded (no such API). "Started applying" = the moment the adjustment takes its spreadsheet turn.
