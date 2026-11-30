# Quarterly budget revision round (Dex, Go)

`budget/flow.go` is the `BudgetRevisionRoundFlow`; `budget/services.go` calls the provided services
(`DEX_TEST_SERVICES_URL`); `cmd/controller` is the Worker plus a minimal HTTP controller.

## Run
    dexcli dev                      # note the printed Dex address
    DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=127.0.0.1:8801 go run ./cmd/controller   # CONTROLLER_ADDR default 127.0.0.1:8080
    curl -X POST :8080/rounds -d '{"roundId":"2026-Q4","adjustments":[{"department":"Marketing","amountUsd":1200}]}'
    curl :8080/rounds/2026-Q4                    # status + each department's outcome
    curl ':8080/rounds/2026-Q4/report?format=text'   # report (JSON without format=text), available once ended

## Model
- `startRound` records every department as `checking`, then fans out one `checkApproval` Step per department (all in parallel; 4h call, method/heartbeat timeout 4.5h) plus one `awaitNextAdjustment` Step.
- A check publishes an event to a Channel. `awaitNextAdjustment` is the only consumer: one event at a time. For an approved one it runs `openDraft -> computeFigures -> saveSheet -> finishAdjustment`, and only then loops back. So two adjustments are never between open and save together, in the order approvals arrive.
- Each stage: 2 attempts max, then its failure route records `failed` and loops on. Compute answering 409 `obsolete` records `withdrawn` (nothing saved). Nothing a department does blocks the others.
- When all departments are saved/failed/withdrawn/rejected, the Flow completes with the report (also stored in the `round-report` Attribute): outcome per department plus apply start/finish times (UTC, RFC 3339).

## Assumptions
- The only user action is starting a round; approvals come from the approval service, so there are no other RPCs.
- A check that answers anything other than `passed` is recorded as `rejected` (nothing applied, no apply times). A check that errors twice is `failed`.
- "Started/finished being applied" = when the applier takes the department up, and when its outcome is recorded.
- No Flow timeout (a round legitimately lasts hours); max 400 departments per round (Dex limit of 1000 active Steps / pending messages); department names must be unique; roundId is the business identity (re-posting the same round is rejected with 409).
- The services give no idempotency key, so a retried compute/save repeats the call; a lost reply to a save that really happened could be applied twice.
- `sheet_version` is returned by the service as a string although SERVICES.md shows a number; both are accepted.
- Dex Web `GetDexSummary/GetDexDisplay` are empty (no UI requested); `dexcli visualize budget/flow.go` is valid.
- Tested against a private `dexcli dev` (port 18801, stopped by PID) with faults: obsolete, save unavailable x2, open unavailable x1. Controller was run with timeouts as in production, but services' compressed test timing; the 4h/5min durations were not waited out.
