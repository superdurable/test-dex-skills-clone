# Budget revision round (Dex, Python)

Flow `BudgetRevisionRound` (budget_round/flow.py): `StartRound` fans out one `CheckApproval` per department
(all parallel; method timeout 4h30m, heartbeat 5h). A passed check goes to `AwaitSheet`, which takes the single
token from channel `sheet-token` (a critical section), then `OpenDraft -> ComputeFigures -> SaveSheet`, each its own
Step with 2 attempts and a failure route (`OpenFailed/ComputeFailed/SaveFailed`) that records "failed". Every exit
of the section returns the token, so at most one adjustment is between draft-open and save, and a failed/withdrawn one never
blocks others. Obsolete (HTTP 409) on compute -> "withdrawn", nothing saved. `FinishRound` waits for one result per
department, then writes the report (Attribute `round-report`, also the Flow output).

Run (needs `dexcli dev` and DEX_TEST_SERVICES_URL):

    python3 -m venv .venv && .venv/bin/pip install dex-python-sdk==1.45.17
    export DEX_SERVER_ADDRESS=localhost:8801
    .venv/bin/python -m budget_round worker &
    .venv/bin/python -m budget_round start '{"Marketing":1000,"Legal":-50}' [--round-id ID]
    .venv/bin/python -m budget_round state ID      # per-department outcomes so far
    .venv/bin/python -m budget_round wait ID       # waits, prints the report

Assumptions: approval result other than "passed" -> outcome "rejected" (not applied); an approval call failing twice -> "failed";
"started/finished applying" = token taken .. save/failure/withdrawal recorded (blank for departments never applied);
department names unique per round; up to ~900 departments per round (Dex limit of 1000 active Steps per run).
No user actions exist besides starting the round and reading state.
