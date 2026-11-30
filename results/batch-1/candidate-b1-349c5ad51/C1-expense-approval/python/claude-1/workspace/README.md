# Expense claims on Dex

- `expense_claims/flow.py` – the `ExpenseClaimFlow` process; `services.py` – fake payroll.
- `expense_claims/controller.py` – `ClaimController` (submit, manager/director decide, retry payment, get_claim)
  and a small CLI: `python -m expense_claims.controller 127.0.0.1:8801 submit C1 eve mia 750 "Flights"`.
- Run `dexcli dev`, then `pytest` (set `DEX_ADDRESS`, default `127.0.0.1:8811`).
