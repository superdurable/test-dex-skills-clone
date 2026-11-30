# Expense claims on Dex (Go, SDK v1.45.16)

- `claims/flow.go` – `ExpenseClaimFlow` (one Flow per claim, ID `expense-claim-<number>`).
- `claims/services.go` – payroll interface; `fakes/` – fixed-result fake.
- `controller/` – starts Worker+Client, `SubmitClaim`, `ManagerDecide`, `FinanceDirectorDecide`, `GetClaim`.
- `cmd/demo` – scenario run. Tests: `DEX_SERVER=<addr from dexcli dev> go test ./controller`.
- FDG check: `dexcli visualize claims/flow.go --schema-version 2.0 --json --out /tmp/out`.

Assumptions: amounts are integer cents (limit 50000); the controller trusts the caller's identity
(only the employee's manager ID is checked); a finance director decision is not identity-checked;
no Dex Web Actions are defined; payroll outage beyond the 6h retry budget pauses 1h and retries with the same reference, forever.
