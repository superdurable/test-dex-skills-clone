# Budget revision round (Dex, Go)

`round/flow.go` is the `BudgetRoundFlow` (one Flow per quarterly round); `round/services.go` calls the provided
approval/spreadsheet services (`DEX_TEST_SERVICES_URL`); `cmd/controller` runs the Worker plus a minimal HTTP controller.

Run (against `dexcli dev`, default gRPC `localhost:8801`):

    dexcli visualize round/flow.go --json --out DIR/budget-round   # must report valid: true
    go build -o controller ./cmd/controller
    DEX_ADDRESS=127.0.0.1:8801 LISTEN=127.0.0.1:8080 ./controller

    POST /rounds {"round_id":"2026-Q4","adjustments":[{"department":"Marketing","amount_usd":1200}, ...]}
    GET  /rounds/{id}          live state per department
    GET  /rounds/{id}/report   report (409 until every adjustment is saved/failed/withdrawn)

Design: start step fans out one approval check per department (parallel, 4h-bounded). After a pass, the department
waits for the single `apply-turn` token (Channel), so only one adjustment at a time is between open-draft and save.
Open / compute / save are separate Steps, each with 2 attempts; exhausted retries route to a failure Step. An obsolete
compute becomes `withdrawn`. Every exit that held the token returns it in the same commit as the outcome, so a failed
or withdrawn adjustment never blocks the others. `compileReport` waits for one "finished" message per department.

Assumptions: an approval result other than `passed` is recorded as `failed` (with detail); two failed attempts of the
approval check also mean `failed`; departments never applied have no start/finish times; "started/finished" =
token acquired / outcome recorded. Department names must be unique within a round. The save response's
`sheet_version` arrives as a string (SERVICES.md says number); both are accepted. Apply order is the order in which
checks finish. Max ~1000 departments per round (Dex active-step limit).
