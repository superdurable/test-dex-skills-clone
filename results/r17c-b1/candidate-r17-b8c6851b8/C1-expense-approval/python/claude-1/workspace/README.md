# Expense claims on Dex (Python, dex-python-sdk 1.45.18)

- `expense_claims/flow.py` – `ExpenseClaimFlow` (one Flow per claim, Flow ID `claim-<number>`).
- `expense_claims/controller.py` – controller + CLI: `worker`, `submit`, `decide`, `status`.
- `tests/test_claims.py` – integration tests (need a Dex server and `DEX_TEST_SERVICES_URL`).

Run: `pip install -e .`; `DEX_SERVER_ADDRESS=host:port expense-claims worker`; use `submit` / `decide` / `status` from another shell.

## Design
- <= 500 USD: auto-approved, then reimbursed. Otherwise the manager decides; a 3-day Timer races the decision.
- Escalation, manager decisions and `decide_claim` share one lock on the `stage` Attribute. Exactly one decision is accepted
  (stage becomes `decided`); every other caller gets `accepted=false` with a reason. A manager decision admitted before
  the escalation commits counts; afterwards only `finance_director` decisions are accepted. Each decision records its role.
- Reimbursement: payroll reference `expense-claim-<number>`, retried for up to 14 days (backoff capped at 5 min) on 503/504/network errors, so a timeout after apply cannot double pay. If retries are exhausted the status is `PAYMENT_FAILED`.
- State (`status`, awaiting decider, decision, payment number) is read via Client Attribute reads, without a Worker.

## Assumptions
- Only the claim's named manager may decide at the manager stage; the finance director's identity is not checked (no directory given).
- Statuses: PENDING_MANAGER, PENDING_FINANCE_DIRECTOR, APPROVED (awaiting payment), REJECTED, PAID, PAYMENT_FAILED.
- Claim number is the identity; resubmitting an existing number is an error. Amount must be > 0.
- `EXPENSE_MANAGER_DEADLINE_SECONDS` overrides the 3-day deadline (tests only).
