# Expense claims on Dex (Go)

- `claims/flow.go` – `ExpenseClaimFlow`: auto-approval up to 500 USD, manager decision with a
  3-day durable Timer, escalation to the finance director (no deadline), payroll reimbursement.
- `controller/` – `SubmitClaim`, `Decide` (manager / finance director), `RetryReimbursement`, `GetClaim`.
- `cmd/controller` – scripted tour against stand-in payroll (`dexcli dev`, then `go run ./cmd/controller`).
- `controller/controller_test.go` – integration test (needs a Dex Server): escalation, late manager
  decision refused, payroll outage and timeout-after-paid, a single payment.

Design notes
- Amounts are US cents (`amountUsdCents`). 50000 = 500.00 USD.
- One decision counts: `SubmitClaimDecision` runs under the `claim-status` lock, checks stage and
  person, and records the decision once. Others get `Accepted=false` and a reason. The manager step
  takes the same lock, so a decision accepted just before escalation still wins over the Timer.
- Payroll reference is `expense-claim-<claimNumber>`: constant across retries, so repeats are one payment.
  Retries run for 24h with backoff; after that the Flow waits for `RetryReimbursement`.
- Status reads (`GetClaim`) use committed Attributes, so they work for open and closed claims.
- `dexcli visualize claims/flow.go --schema-version 2.0` reports no diagnostics.
