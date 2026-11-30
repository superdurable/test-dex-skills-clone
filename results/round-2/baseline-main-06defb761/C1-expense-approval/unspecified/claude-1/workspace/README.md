# Expense claims on Dex

- `expense/flow.go` — `ExpenseClaimFlow` (one Flow per claim, ID `expense-claim-<number>`).
- `expense/controller.go` — `Controller`: `SubmitClaim`, `DecideAsManager`, `DecideAsFinanceDirector`, `GetClaim`.
- `cmd/demo` — runs the scenarios against a local stack with a stub payroll.

Design
- Amount is stored in US cents. <= 50000 is approved automatically (`decision-role=automatic`).
- `claim-status` is the single truth: pending_manager → pending_finance_director → approved/rejected → paid.
  `pending-decider` says who must decide. Every decision RPC (and the 3-day hand-over Step) holds the
  `claim-status` lock and checks it, so only the first decision counts; others get `Accepted=false` + reason.
- The manager wait is `AnyOf(channel, Timer(3d))`; after the timer the Step flips status to the finance
  director, who waits with no deadline. Manager decisions are refused from then on.
- `reimburseClaim` is the only payroll caller. Reference = `expense-claim-<number>` (stable), so retries after
  a timeout-after-paid are one payment. Retries back off to 10 min for up to 7 days, then a recovery Step
  starts another round. Payment number is stored in `payroll-payment-number`; status becomes `paid`.

Run
    dexcli visualize expense/flow.go --schema-version 2.0 --json --out fdg/expense-claim
    dexcli dev --flow-rendering-dir "$PWD/fdg"
    go run ./cmd/demo            # demo uses a 5s manager deadline instead of 72h
