# Expense claims on Dex (Python)

- `expense_claim_flow.py` – the process (`ExpenseClaimFlow`, Flow ID = claim number)
- `app.py` – registry / worker / client wiring
- `controller.py` – CLI: `worker`, `submit`, `decide`, `status`
- `defs/` – FDG graph from `dexcli visualize expense_claim_flow.py --json --out defs/expense-claim`

Run: `python -m venv .venv && .venv/bin/pip install dex-python-sdk`, start `dexcli dev`, then
`DEX_ADDRESS=host:port DEX_TEST_SERVICES_URL=... .venv/bin/python controller.py worker`, and use
`submit` / `decide` / `status` (see the docstring in controller.py). `EXPENSE_ESCALATION_SECONDS`
(or `--escalation-seconds`) shortens the 3-day escalation for testing; it is stored in the claim's start input.

Design: one lock on the claim state attribute is shared by the decision RPC and the escalation step, so exactly one
decision (or the escalation) wins; losers get `accepted:false` with a reason. Payroll is called with reference
`expense-claim-<number>`, retried (capped backoff, up to 30 days) on 503/504/network errors.

Assumptions: only the named manager may decide at manager stage; any finance-director actor may decide at that stage;
a manager decision after escalation is refused; a rejected claim is final; amount exactly 500 is auto-approved;
claim numbers are unique (duplicate submit is reported, not restarted). No authentication is implemented.
