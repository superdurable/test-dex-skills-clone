# Expense claims (Dex, TypeScript)

- `src/claimFlow.ts` – `ExpenseClaimFlow` (Flow ID = claim number).
- `src/main.ts` – minimal HTTP controller + Worker.

Run: `npm install && npm run build`, then
`DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=... PORT=3000 npm start`
(optional `MANAGER_TIMEOUT_MS` shortens the 3-day manager deadline for testing only).

API
- `POST /claims` `{claimNumber, employee, manager, amountUsd, description}` → state (201); 409 if the number exists with different content.
- `POST /claims/:n/decision` `{by:"manager"|"finance_director", decision:"approve"|"reject", comment?, user?}` → 200, or 409 "decision not accepted" for the losing/late/wrong-stage decision.
- `GET /claims/:n` → `{claim, status, pendingDecider?, decision?, paymentNumber?}`; status is one of
  awaiting_manager_approval, awaiting_finance_director_approval, approved, rejected, paid.

Assumptions
- Exactly 500 USD is auto-approved. Auto-approval shows decision.by = "system".
- The manager timer runs 3 days from when the manager stage starts; a manager decision accepted before the timer is processed still counts, after escalation it is rejected.
- Decisions are serialized by one Attribute lock; a lock conflict is retried by the controller, so the loser is told "not accepted".
- `user` on a decision is recorded but not checked against the claim's manager (no authentication was specified).
- Payroll reference is `expense-claim-<claimNumber>`; failures (503/504/other) retry with backoff for up to 30 days. After that the Flow fails and status stays "approved".
- A finished claim stays readable while Dex retains the closed run (7 days by default).
