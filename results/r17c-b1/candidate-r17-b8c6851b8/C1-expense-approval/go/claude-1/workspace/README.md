# Expense claims on Dex (Go)

- `claims/flow.go` – `ExpenseClaimFlow`, one Flow per claim (Flow ID `expense-claim-<claim number>`).
- `cmd/controller` – minimal HTTP controller that runs the Worker and exposes:
  - `POST /claims` `{claim_number, employee, manager, amount_usd, description}`
  - `POST /claims/{n}/decisions` `{role: "manager"|"finance_director", actor?, approved, comment?}` → 200 accepted, 409 `accepted:false` when not accepted
  - `GET /claims/{n}` → status (`pending_manager`, `pending_finance_director`, `approved`, `rejected`, `paid`, `payment_failed`), who must decide, decision, `payment_number`

Run: `DEX_ADDRESS=<dex grpc host:port> DEX_TEST_SERVICES_URL=... CONTROLLER_ADDR=127.0.0.1:8080 go run ./cmd/controller`

Design: decisions and the 3-day escalation share one Attribute lock on the claim state, so exactly one counts; the loser is told `accepted:false`. Payment uses reference `expense-claim-<n>`, retried up to 30 days.

Assumptions: the actor name is recorded but not checked against the manager; claims stay readable (Flow stays open) after final states; if payroll is unreachable for 30 days the status becomes `payment_failed`.
