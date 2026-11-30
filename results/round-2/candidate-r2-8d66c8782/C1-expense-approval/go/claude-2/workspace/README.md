# Expense claims on Dex (Go)

- `claims/flow.go` – `ExpenseClaimFlow`: one Flow per claim (ID `expense-claim-<claimNumber>`).
- `claims/payroll.go` – payroll boundary plus `FixedPayroll`, a stand-in returning a fixed result (`PAY-<reference>`).
- `claims/controller.go` – minimal controller: `SubmitClaim`, `ManagerDecide`, `FinanceDirectorDecide`, `RetryPayment`, `GetClaim`.
- `claims/app.go` – Worker and Client bootstrap. `cmd/controller` – demo against a Dex Server.
- `claims/claims_test.go` – integration tests on a real local Dex Server (`dexcli` on PATH).

Amounts are whole US cents (`AmountCents`); 500 USD = 50000.

## How the rules are met
- **Auto approval**: the first Step compares the amount with 500 USD and sets the status; callers never supply a status.
- **Deadline / escalation**: one waiting Step races the manager-decision Channel against a durable 3-day Timer. On the Timer the claim moves to the finance director, who waits with no deadline.
- **One decision counts**: decision RPCs run under a lock on `pending-decider`. The first one flips it to `none` and publishes the decision; any other gets `DecisionReceipt{Accepted:false, Reason}`. After escalation the manager gets `claim-moved-to-finance-director`. Each accepted decision records its role (`manager`, `finance-director`, or `automatic`). A decision accepted just before the deadline still counts.
- **Pay exactly once**: `reimburseClaim` sends payroll the claim number as the reference, so every retry (including after a timeout that followed a real payment) is the same payment. Retries back off up to 10 minutes for 48 hours; after that the claim waits for finance (`RetryPayment`) and `paymentIssue` is shown.
- **Visibility**: `GetClaim` reads committed Attributes (works for closed claims): status (`awaiting-manager`, `awaiting-finance-director`, `approved`, `rejected`, `paid`), `waitingFor`, decision role/person/comment, `paymentNumber`.

The decision RPCs return a receipt, so they are not registered as Dex Web Actions (Actions must return no output).
Authentication and permission checks belong in front of the controller; the Flow only checks that the manager decision comes from the claim's manager.

## Run
    dexcli dev                       # Dex Server on 127.0.0.1:8801
    go run ./cmd/controller
    go test ./claims                 # starts its own dexcli dev on ports 18801/18802
    dexcli visualize claims/flow.go --schema-version 2.0 --json --out fdg/expense-claim
