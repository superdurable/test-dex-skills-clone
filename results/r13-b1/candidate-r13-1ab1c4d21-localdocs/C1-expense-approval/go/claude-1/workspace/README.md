# Expense claims on Dex (Go)

- `claims/` – the `ExpenseClaimFlow` (Flow ID = claim number).
- `cmd/controller/` – Worker plus JSON HTTP controller.

Run: `DEX_ADDRESS=localhost:8801 CONTROLLER_ADDR=127.0.0.1:8080 go run ./cmd/controller`
(needs `DEX_TEST_SERVICES_URL`; optional `ESCALATION_SECONDS` shortens the 3-day manager window for testing only).

- `POST /claims` `{claim_number, employee, manager, amount_usd, description}`
- `POST /claims/{n}/decision` `{source: manager|finance_director, decider, approved, comment, request_id?}` → 200 if it counted, 409 `accepted:false` if not
- `GET /claims/{n}` → status (`awaiting_manager`, `awaiting_finance_director`, `approved`, `rejected`, `paid`), who must decide, the counted decision, `payment_number`.

Assumptions: a manager decision must come from the claim's named manager; any decider name is accepted for the finance director (no auth/identity layer);
the payment reference is `expense-claim-<number>`; payroll is retried up to 30 days; "approved" shows until payroll succeeds;
a decision accepted before the escalation step runs counts; amount is a float in USD.
