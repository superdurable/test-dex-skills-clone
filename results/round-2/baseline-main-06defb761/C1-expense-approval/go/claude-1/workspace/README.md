# Expense claims on Dex

- `expenseclaim/flow.go` – `ExpenseClaimFlow`: one run per claim (Flow ID `expense-claim-<claimNumber>`).
- `controller/` – starts Worker+Client, `SubmitClaim`, `ManagerDecide`, `FinanceDirectorDecide`, `GetClaim`.
- `cmd/demo/` – walks the journeys with a fixed-result payroll stub.

Run: `dexcli visualize expenseclaim/flow.go --schema-version 2.0 --json --out DIR/expense-claim`,
`dexcli dev --flow-rendering-dir DIR`, then `go run ./cmd/demo` (`-manager-deadline` shortens the 3 days).

Rules: claims <= 500 USD auto-approve. Otherwise the manager decides for 72h, then only the finance director.
Decisions run as RPCs under a lock on the status Attribute, so only the first counts; others get `ErrDecisionNotAccepted`.
Payment uses reference `expense-claim-<claimNumber>`, retried (backoff, 24h budget, then 1h pause and again) until paid.
