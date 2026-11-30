# Expense claims on Dex

Dex Go SDK `v1.45.16` (blob-cache `v0.1.2`), `dexcli v1.47.20`. Go only.

- `claims/expense_claim_flow.go` — `ExpenseClaimFlow`, the whole process. One Flow per claim, Flow ID `expense-claim-<claimNumber>`.
- `claims/payroll.go` — payroll interface and a fixed-result replacement.
- `controller/controller.go` — `SubmitClaim`, `DecideAsManager`, `DecideAsFinanceDirector`, `GetClaim`, plus Worker/Client bootstrap.
- `controller/controller_test.go` — integration tests; each run starts its own isolated `dexcli dev`.
- `cmd/demo` — walks one claim through the controller.

## Design

Steps: `recordClaim` → (≤ 500 USD) `reimburseEmployee`, or `awaitManagerDecision` (decision or 3-day Timer) → `awaitFinanceDirectorDecision` (no deadline) → `reimburseEmployee`. Rejection completes the Flow. `recordReimbursementFailure` is the failure route of the payment Step.

- **One decision counts.** Both decision RPCs hold the `Status` attribute lock and the escalation Step's `Execute` holds the same lock. The first to commit moves `Status` out of its pending value; every other decision finds the wrong status and returns `Accepted: false` with a reason. A manager decision that arrives after escalation is refused the same way, so only the finance director's counts. Each decision records its role (`MANAGER`, `FINANCE_DIRECTOR`, `AUTOMATIC`) and actor.
- **Pay once.** `reimburseEmployee` calls payroll with the reference `expense-claim-<claimNumber>`, the same on every retry. A timeout after payroll paid is retried with that reference and is one payment. Retries back off to 15 minutes and last up to 14 days; after that `PaymentIssue` is recorded and the Flow fails with the claim still `APPROVED`. An operator can restart it from Dex Web, and the same reference keeps it safe.
- **State.** Dex Attributes only; no database. `GetClaim` reads them with `GetAttributes`, so it works while the claim is open and after it closes. `Status` is `PENDING_MANAGER`, `PENDING_FINANCE_DIRECTOR`, `APPROVED`, `REJECTED` or `PAID`; the view adds who must decide and the payroll payment number.
- **Submit.** Start identity is the claim number, with a request ID that includes a hash of the claim. Resubmitting the same claim is a no-op. A different claim with the same number returns `ErrClaimConflict`.
- **Authorization.** The controller is the trusted boundary and takes an already-authenticated actor ID. The Flow checks that a manager decision comes from the claim's manager and a director decision from the configured finance director. Decisions are not Dex Web Actions (an Action must return `dex.None`, which could not tell the second decider they were refused).

## Run

```bash
dexcli visualize claims/expense_claim_flow.go --schema-version 2.0 --json --out .dex/flows/expense-claim
dexcli dev --flow-rendering-dir .dex/flows        # prints the Server and Dex Web addresses
go run ./cmd/demo -server 127.0.0.1:8801
go test ./...                                      # needs dexcli on PATH; about 40 s
```

Only the payroll service is replaced (`FixedPayroll`); the tests use a recording payroll that times out after paying.
