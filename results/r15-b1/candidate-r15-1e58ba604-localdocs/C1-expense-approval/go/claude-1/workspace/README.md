# Expense claims on Dex (Go)

- `claims/flow.go` – the `ExpenseClaimFlow` (one Flow per claim; Flow ID = claim number).
- `cmd/controller` – Worker + minimal HTTP controller.

Run: start `dexcli dev` (note its Dex Server address), then
`DEX_TEST_SERVICES_URL=... go run ./cmd/controller -dex-address 127.0.0.1:<port> -listen 127.0.0.1:8090`
(`EXPENSE_MANAGER_DEADLINE=6s` shortens the 72h manager deadline for testing).

API: `POST /claims`, `POST /claims/{n}/decisions` (`{role: manager|finance_director, actor, approve, comment}`; 200 accepted, 409 not accepted), `GET /claims/{n}`.

Design: claims <= 500 USD are auto-approved. Otherwise the manager decides within the deadline (a Timer racing a decision Channel); then it escalates to the finance director (no deadline). Decisions go through an RPC under one lock on a gate Attribute, so exactly one counts per stage and the deadline escalation cannot race an admitted decision; the other caller gets `accepted:false`. Payment uses reference `expense-claim-<claimNumber>` with retries (up to 24h, then a 15-minute pause and retry, indefinitely).

Assumptions: "more than 500" is escalated, exactly 500 is auto-approved; the manager decision must come from the claim's manager name; any actor may act as finance director (no auth/identity system); the status is `pending_manager`, `pending_finance_director`, `approved`, `rejected`, `paid` (+ `paymentNumber`); `approved` is brief before payment completes, and a decision is shown in state once its Step has processed it.
