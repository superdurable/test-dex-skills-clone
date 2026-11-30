# Expense claims on Dex (Python)

- `expense_claims/expense_claim_flow.py` — the process: one `ExpenseClaimFlow` per claim (Flow ID = claim number).
- `expense_claims/payroll_service.py` — fixed-result stand-in for payroll (idempotent by reference).
- `expense_claims/controller.py` — starts Worker + Client; actions: `submit_claim`, `manager_decide`,
  `finance_director_decide`, `get_claim_status`.
- `run_scenarios.py` — drives every action against a local server.

```
uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt
dexcli dev                      # note the printed Dex address
.venv/bin/python run_scenarios.py 127.0.0.1:8801
```

Design: decisions are RPCs serialized by a lock on the claim-state attribute, so only the first counts and
the other gets `accepted=False` with a reason. The manager step and the 3-day deadline use the same lock,
so a late manager decision is refused after escalation. Payment uses the claim number as the payroll
reference and Step retries (backoff capped at 5 min, up to 3 days), so a timeout after paying or an outage re-calls
payroll with the same reference.
