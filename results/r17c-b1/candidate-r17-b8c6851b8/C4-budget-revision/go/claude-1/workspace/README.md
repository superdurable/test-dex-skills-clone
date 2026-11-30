# Quarterly budget revision round (Dex, Go)

Run: `dexcli dev` (or any Dex server), then
`DEX_TEST_SERVICES_URL=... go run ./cmd/controller -dex-address 127.0.0.1:8801 -listen 127.0.0.1:8090`

- `POST /rounds` `{"roundId":"2026-Q4","adjustments":[{"department":"Marketing","amountUsd":1000}]}`
- `GET /rounds/{id}` live per-department state (+ report when complete)
- `GET /rounds/{id}/report[?format=text]` finance report (409 until the round ends)

Design: one `BudgetRoundFlow` per round. A Join forks one branch per department (approval checks run in parallel);
a passed adjustment waits for the single `apply-slot` token (Channel), then runs OpenDraft -> ComputeFigures -> SaveSheet
as separate Steps (2 attempts each; failed save never recomputes). The token is returned on save, withdrawal or failure,
so at most one adjustment is between draft-open and save. Failures/withdrawals still report to the Join, so the report
Step runs when every department is saved, failed or withdrawn.
