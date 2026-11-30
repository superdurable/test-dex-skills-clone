# Budget revision round (Dex, Python)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`.
Run (address = the Dex server printed by `dexcli dev`):

    export DEX_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=...
    PYTHONPATH=. .venv/bin/python controller.py worker                # long-lived
    PYTHONPATH=. .venv/bin/python controller.py start r1 round.json   # [{"department","amount_usd"},..]
    PYTHONPATH=. .venv/bin/python controller.py status r1             # per-department state
    PYTHONPATH=. .venv/bin/python controller.py report r1 --wait 600  # finance report text

Design: one Flow `BudgetRevisionRoundFlow`. Approval checks run as parallel Steps. A passed
adjustment waits for the single `turn` Channel token (AcquireTurn); OpenDraft -> ComputeFigures -> SaveSheet
run as separate Steps (2 attempts each, failure route RecordFailed; obsolete -> RecordWithdrawn). Every exit
returns the token, so applications never overlap and a failed one never blocks others. Each department posts a
Record; AwaitAll builds the report (per department outcome, started/finished applying) and stores it as an Attribute.

Assumptions: the approval check also gets 2 attempts; an approval result other than "passed" is recorded as
failed (no start time, since it was never applied); "started applying" = turn acquired (just before open draft),
"finished" = outcome recorded; department names must be unique; there are no human actions beyond starting the round.
Obsolete is only recognised on compute (HTTP 409 outcome=obsolete). Timestamps are UTC ISO-8601.
