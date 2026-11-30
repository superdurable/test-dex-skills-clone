# Expense claims on Dex (Python)

- `expense_claims/flow.py` – the `ExpenseClaimFlow` process (one Flow per claim, Flow ID `expense-claim-<claim number>`).
- `expense_claims/services.py` – fake payroll service (fixed result, idempotent by reference).
- `expense_claims/controller.py` – `ClaimController` (submit, manager decision, finance director decision, read state) and `Application` (Registry/Worker/Client wiring); `python -m expense_claims.controller <server>` runs a demo.
- `tests/test_payroll.py` – payroll failure test.

## Run

    uv venv .venv && uv pip install --python .venv/bin/python -e '.[test]'
    dexcli dev                                   # prints the Server address (default 127.0.0.1:8801)
    PYTHONPATH=. .venv/bin/python -m expense_claims.controller 127.0.0.1:8801
    dexcli visualize expense_claims/flow.py --schema-version 2.0 --json --out graph/expense-claim

## Behavior

1. `ReviewClaim` approves claims <= 500.00 USD itself; larger ones go to `AwaitManagerDecision`.
2. `AwaitManagerDecision` races the manager Channel against a 3-day Timer (decision declared first). On expiry the claim moves to `AwaitFinanceDirectorDecision` (no deadline). Afterwards only the finance director's decision is accepted.
3. Both decision RPCs run under a lock on `pending-decider`. The first valid one flips it to `none` and publishes the decision; any other gets `DecisionReceipt(accepted=False, reason=...)`. A decision accepted just as the Timer fires is still honored (the Timer branch re-waits when the gate is already `none`).
4. `ReimburseClaim` calls payroll with the stable reference `expense-claim-<number>`. Short retries; if still failing, `WaitBeforePayrollRetry` waits a durable 15 minutes and retries, indefinitely. A timeout after payment is safe because the reference makes repeats one payment.
5. State (`get_claim`): status `awaiting-manager | awaiting-finance-director | approved | rejected | paid`, `pending_decider`, the decision (role, decider, comment), payment number, payroll state.
