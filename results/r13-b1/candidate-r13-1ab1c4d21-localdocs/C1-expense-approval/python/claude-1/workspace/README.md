# Expense claims on Dex (Python, dex-python-sdk 1.45.17)

## Run
    python3 -m venv .venv && .venv/bin/pip install dex-python-sdk
    dexcli dev                      # or any Dex server; set DEX_SERVER_ADDRESS (default localhost:8801)
    export DEX_TEST_SERVICES_URL=...   # payroll service
    .venv/bin/python -m expense_claims.app          # Worker (keep running)
    PYTHONPATH=. .venv/bin/python -m expense_claims.controller submit C-1 ann bob 900 "laptop bag"
    ... controller manager C-1 bob approve "ok" | director C-1 dina reject | status C-1 | escalate C-1
Library: `expense_claims.controller.ClaimController` (submit_claim, manager_decision,
finance_director_decision, get_claim, escalate_now). `e2e_test.py` is an end-to-end script.

## Model
One `ExpenseClaimFlow` per claim; Flow ID = claim number.
SubmitClaim -> (<=500 USD: approved automatically -> PayClaim) | AwaitManager (decision or 3-day Timer)
-> AwaitFinanceDirector (no deadline) -> PayClaim -> done. Rejected claims complete as `rejected`.
- State (readable any time via Attributes): status = submitted | pending_manager | pending_finance_director | approved | rejected | paid, the counting decision (role, who, approve, comment), payment number.
- Single decision: `decide_claim` is a transactional RPC holding a lock on the status attribute. The first valid decision sets approved/rejected; later ones get `accepted=False` with a reason. The 3-day escalation takes the same lock, so after escalation manager decisions are refused and only the finance director counts.
- Payment: `PayClaim` calls payroll with reference `expense-claim-<claim number>`, so retries/timeouts-after-apply are one payment. Dex retries with backoff for 12h; if still failing it waits 1h (PayLater) and tries again with the same reference, indefinitely.

## Assumptions
- A manager decision must name the claim's manager; any finance director identity is accepted.
- A manager decision committed just before the escalation Timer is processed still counts (soft 3-day cutoff).
- Claim number reuse is rejected; re-submitting the identical claim is a harmless no-op.
- `escalate_now` (skip the manager Timer) is an operations/test helper, not an employee action.
- Amount is a positive float in USD; exactly 500 is auto-approved.
- The controller is a library/CLI, not a service; the worker uses its own blob cache dir (`DEX_BLOB_CACHE`), the controller another.
